import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inspiro_mobile/features/auth/services/phone_auth_service.dart';
import 'package:inspiro_mobile/features/auth/services/server_otp_service.dart';

/// Answers every request with whatever the test hands it, and remembers what
/// was asked, so the service is exercised against the API's real wire format
/// without a server.
class _FakeApi implements HttpClientAdapter {
  _FakeApi(this._answer);

  final FutureOr<ResponseBody> Function(RequestOptions request) _answer;
  final List<RequestOptions> requests = [];

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    requests.add(options);
    return _answer(options);
  }

  @override
  void close({bool force = false}) {}
}

ResponseBody _json(int status, Map<String, dynamic> body) => ResponseBody.fromString(
      jsonEncode(body),
      status,
      headers: {
        Headers.contentTypeHeader: [Headers.jsonContentType],
      },
    );

Dio _dio(_FakeApi api) => Dio(BaseOptions(baseUrl: 'https://api.test'))..httpClientAdapter = api;

Map<String, dynamic> _failure(String code, String message) => {
      'success': false,
      'error': {'code': code, 'message': message},
    };

const _phone = '+919876543210';

void main() {
  group('how the server wants a number verified', () {
    test('an SMS it sent itself, with the wait before another', () async {
      final api = _FakeApi((_) => _json(200, {
            'success': true,
            'data': {'method': 'sms', 'resendAfter': 60, 'message': 'OTP sent'},
          }));

      final delivery = await ServerOtpService.request(_phone, dio: _dio(api));

      expect(delivery, isA<SmsDelivery>());
      expect((delivery as SmsDelivery).resendAfter, 60);
      // Fastify refuses a JSON request with an empty body, so the number must
      // really be in it.
      expect(api.requests.single.path, '/api/v1/auth/send-otp');
      expect(api.requests.single.data, {'phone': _phone});
    });

    test('Firebase, when the server says so', () async {
      final api = _FakeApi((_) => _json(200, {
            'success': true,
            'data': {'method': 'firebase', 'message': 'Verify this number on the device'},
          }));
      expect(await ServerOtpService.request(_phone, dio: _dio(api)), isA<FirebaseDelivery>());
    });

    test('a refusal for this number stops the user, in the server\'s words', () async {
      final api = _FakeApi((_) => _json(
            429,
            _failure('OTP_RATE_LIMITED', 'Please wait before requesting another OTP'),
          ));

      await expectLater(
        ServerOtpService.request(_phone, dio: _dio(api)),
        throwsA(isA<OtpRefused>()
            .having((e) => e.message, 'message', 'Please wait before requesting another OTP')),
      );
    });

    test('the limit a whole network shares does not: Firebase still works', () async {
      // What the API answers when too many requests come from one address,
      // such as a classroom signing in together on the campus Wi-Fi.
      final api = _FakeApi((_) => _json(
            429,
            _failure('INTERNAL_ERROR', 'Rate limit exceeded, retry in 1 minute'),
          ));
      expect(await ServerOtpService.request(_phone, dio: _dio(api)), isA<FirebaseDelivery>());
    });

    test('a server error falls back to Firebase', () async {
      final api = _FakeApi((_) => _json(500, _failure('INTERNAL_ERROR', 'An internal error occurred')));
      expect(await ServerOtpService.request(_phone, dio: _dio(api)), isA<FirebaseDelivery>());
    });

    test('no network falls back to Firebase', () async {
      final api = _FakeApi((request) => throw DioException.connectionError(
            requestOptions: request,
            reason: 'Failed host lookup',
          ));
      expect(await ServerOtpService.request(_phone, dio: _dio(api)), isA<FirebaseDelivery>());
    });

    test('a server that does not answer in time falls back to Firebase', () async {
      final never = Completer<ResponseBody>();
      final api = _FakeApi((_) => never.future);
      final delivery = await ServerOtpService.request(
        _phone,
        dio: _dio(api),
        patience: const Duration(milliseconds: 40),
      );
      expect(delivery, isA<FirebaseDelivery>());
      expect(api.requests, hasLength(1));
    });

    test('a reply it cannot read falls back to Firebase', () {
      expect(ServerOtpService.interpret(null), isA<FirebaseDelivery>());
      expect(ServerOtpService.interpret('OTP sent'), isA<FirebaseDelivery>());
      expect(ServerOtpService.interpret({'success': true}), isA<FirebaseDelivery>());
      expect(
        ServerOtpService.interpret({
          'success': true,
          'data': {'method': 'whatsapp'},
        }),
        isA<FirebaseDelivery>(),
      );
      // The answer of a server from before it named a method: it sent nothing
      // this build could rely on.
      expect(
        ServerOtpService.interpret({
          'success': true,
          'data': {'message': 'OTP sent', 'resendAfter': 60},
        }),
        isA<FirebaseDelivery>(),
      );
      expect(
        ServerOtpService.interpret({
          'success': false,
          'data': {'method': 'sms', 'resendAfter': 60},
        }),
        isA<FirebaseDelivery>(),
      );
    });

    test('an SMS answer without a usable wait gets a minute', () {
      for (final wait in [null, 0, -5, '60', 12.5]) {
        final delivery = ServerOtpService.interpret({
          'success': true,
          'data': {'method': 'sms', 'resendAfter': wait},
        });
        expect((delivery as SmsDelivery).resendAfter, 60, reason: 'resendAfter: $wait');
      }
    });
  });

  group('checking a code the server sent', () {
    test('returns the session the API issues', () async {
      final api = _FakeApi((_) => _json(200, {
            'success': true,
            'data': {
              'accessToken': 'header.payload.signature',
              'user': {'id': 'u1', 'name': 'Asha', 'phone': '9876543210', 'role': 'student'},
            },
          }));

      final session = await ServerOtpService.verify(phoneE164: _phone, code: '482913', dio: _dio(api));

      expect(session['accessToken'], 'header.payload.signature');
      expect((session['user'] as Map)['id'], 'u1');
      expect(api.requests.single.path, '/api/v1/auth/verify-otp');
      expect(api.requests.single.data, {'phone': _phone, 'otp': '482913'});
    });

    Future<DioException> failWith(int status, String code, String message) async {
      final api = _FakeApi((_) => _json(status, _failure(code, message)));
      try {
        await ServerOtpService.verify(phoneE164: _phone, code: '000000', dio: _dio(api));
      } on DioException catch (e) {
        return e;
      }
      fail('verify should have thrown');
    }

    test('words a wrong or expired code for the user', () async {
      final e = await failWith(401, 'INVALID_OTP', 'Invalid or expired OTP');
      expect(ServerOtpService.errorCode(e), 'INVALID_OTP');
      expect(ServerOtpService.describe(e), contains('not correct'));
    });

    test('says to request a new code after too many wrong ones', () async {
      final e = await failWith(429, 'OTP_ATTEMPTS_EXCEEDED', 'Too many wrong codes. Please request a new one.');
      expect(ServerOtpService.describe(e), 'Too many wrong codes. Request a new one.');
    });

    test('leaves any other failure to the usual wording', () async {
      final e = await failWith(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
      expect(ServerOtpService.describe(e), isNull);
    });

    test('reads the code where the app\'s own client puts it', () {
      // ApiClient's interceptor rewrites API errors: the code moves to `error`.
      final rewritten = DioException(
        requestOptions: RequestOptions(path: '/api/v1/auth/verify-otp'),
        message: 'Invalid or expired OTP',
        error: 'INVALID_OTP',
      );
      expect(ServerOtpService.errorCode(rewritten), 'INVALID_OTP');
    });
  });

  test('the review numbers are Firebase-only, and nobody else is', () {
    expect(PhoneAuthService.isFictional('+917000000001'), isTrue);
    expect(PhoneAuthService.isFictional('+917000000002'), isTrue);
    expect(PhoneAuthService.isFictional(_phone), isFalse);
    expect(PhoneAuthService.isFictional('7000000001'), isFalse);
  });
}
