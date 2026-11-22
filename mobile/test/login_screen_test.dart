import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:inspiro_mobile/features/auth/screens/login_screen.dart';
import 'package:inspiro_mobile/features/auth/services/server_otp_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

// The sign-in screen driven the way a student drives it, against a fake API.
// Firebase is not initialised in a test, so whenever the screen takes the
// Firebase path it stops at "unavailable on this build": that message is how
// these tests tell the two paths apart.

typedef _Answer = ResponseBody Function(RequestOptions request);

class _FakeApi implements HttpClientAdapter {
  _Answer sendOtp = (_) => throw StateError('send-otp was not expected');
  _Answer verifyOtp = (_) => throw StateError('verify-otp was not expected');
  final List<RequestOptions> requests = [];

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    requests.add(options);
    if (options.path.endsWith('/send-otp')) return sendOtp(options);
    if (options.path.endsWith('/verify-otp')) return verifyOtp(options);
    throw StateError('unexpected request to ${options.path}');
  }

  @override
  void close({bool force = false}) {}

  List<String> get paths => requests.map((r) => r.path.split('/').last).toList();
}

ResponseBody _json(int status, Map<String, dynamic> body) => ResponseBody.fromString(
      jsonEncode(body),
      status,
      headers: {
        Headers.contentTypeHeader: [Headers.jsonContentType],
      },
    );

ResponseBody _sms(RequestOptions _) => _json(200, {
      'success': true,
      'data': {'method': 'sms', 'resendAfter': 60, 'message': 'OTP sent'},
    });

ResponseBody _firebase(RequestOptions _) => _json(200, {
      'success': true,
      'data': {'method': 'firebase', 'message': 'Verify this number on the device'},
    });

ResponseBody _failure(int status, String code, String message) => _json(status, {
      'success': false,
      'error': {'code': code, 'message': message},
    });

ResponseBody _session(RequestOptions _) => _json(200, {
      'success': true,
      'data': {
        'accessToken': 'header.payload.signature',
        'user': {'id': 'u1', 'name': 'Asha Nair', 'phone': '9876543210', 'role': 'student'},
      },
    });

const _unavailable = 'Sign-in is unavailable on this build';

void main() {
  late _FakeApi api;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    api = _FakeApi();
    ServerOtpService.debugDio = Dio(BaseOptions(baseUrl: 'https://api.test'))
      ..httpClientAdapter = api;
  });

  tearDown(() => ServerOtpService.debugDio = null);

  Future<void> open(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.reset);

    final router = GoRouter(
      initialLocation: '/login',
      routes: [
        GoRoute(path: '/login', builder: (_, __) => const LoginScreen()),
        GoRoute(path: '/home', builder: (_, __) => const Scaffold(body: Text('HOME'))),
      ],
    );
    await tester.pumpWidget(ProviderScope(child: MaterialApp.router(routerConfig: router)));
    await tester.pump();
  }

  /// Lets the fake API answer and the screen rebuild, without running the
  /// resend countdown out.
  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }
  }

  Future<void> askForCode(WidgetTester tester, String tenDigits) async {
    await tester.enterText(find.byType(TextField), tenDigits);
    await tester.tap(find.text('Sign up with OTP'));
    await settle(tester);
  }

  Future<void> typeCode(WidgetTester tester, String code) async {
    await tester.enterText(find.byType(TextField), code);
    await settle(tester);
  }

  /// Takes the screen down and lets the resend countdown notice.
  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 2));
  }

  testWidgets('a code the server sent is checked by the server, and signs in', (tester) async {
    api.sendOtp = _sms;
    api.verifyOtp = _session;
    await open(tester);

    await askForCode(tester, '9876543210');
    expect(find.text('Verify OTP'), findsOneWidget);
    expect(find.text('Resend code in 60s'), findsOneWidget);
    expect(find.textContaining(_unavailable), findsNothing);

    await typeCode(tester, '482913');
    expect(find.text('HOME'), findsOneWidget);

    expect(api.paths, ['send-otp', 'verify-otp']);
    expect(api.requests[0].data, {'phone': '+919876543210'});
    expect(api.requests[1].data, {'phone': '+919876543210', 'otp': '482913'});
    final saved = await SharedPreferences.getInstance();
    expect(saved.getString('access_token'), 'header.payload.signature');
    expect(saved.getString('user_id'), 'u1');

    await close(tester);
  });

  testWidgets('a wrong code is explained and the right one still works', (tester) async {
    api.sendOtp = _sms;
    api.verifyOtp = (_) => _failure(401, 'INVALID_OTP', 'Invalid or expired OTP');
    await open(tester);
    await askForCode(tester, '9876543210');

    await typeCode(tester, '000000');
    expect(find.textContaining('not correct'), findsOneWidget);
    expect(find.text('Verify OTP'), findsOneWidget);
    expect(find.text('HOME'), findsNothing);

    api.verifyOtp = _session;
    await typeCode(tester, '482913');
    expect(find.text('HOME'), findsOneWidget);

    await close(tester);
  });

  testWidgets('too many wrong codes says to request a new one', (tester) async {
    api.sendOtp = _sms;
    api.verifyOtp =
        (_) => _failure(429, 'OTP_ATTEMPTS_EXCEEDED', 'Too many wrong codes. Please request a new one.');
    await open(tester);
    await askForCode(tester, '9876543210');

    await typeCode(tester, '000000');
    expect(find.text('Too many wrong codes. Request a new one.'), findsOneWidget);

    await close(tester);
  });

  testWidgets('a number refused for asking too often sees the wait, and no code screen', (tester) async {
    api.sendOtp = (_) => _failure(
          429,
          'OTP_RATE_LIMITED',
          'Too many codes were requested for this number today. Please try again tomorrow.',
        );
    await open(tester);

    await askForCode(tester, '9876543210');
    expect(
      find.text('Too many codes were requested for this number today. Please try again tomorrow.'),
      findsOneWidget,
    );
    expect(find.text('Verify OTP'), findsNothing);
    expect(find.textContaining(_unavailable), findsNothing);

    await close(tester);
  });

  testWidgets('"firebase" from the server goes to Firebase', (tester) async {
    api.sendOtp = _firebase;
    await open(tester);
    await askForCode(tester, '9876543210');

    expect(find.textContaining(_unavailable), findsOneWidget);
    expect(api.paths, ['send-otp']);

    await close(tester);
  });

  testWidgets('a server in trouble does not block sign-in: Firebase is used', (tester) async {
    api.sendOtp = (_) => _failure(500, 'INTERNAL_ERROR', 'An internal error occurred');
    await open(tester);
    await askForCode(tester, '9876543210');
    expect(find.textContaining(_unavailable), findsOneWidget);

    await close(tester);
  });

  testWidgets('the request limit a network shares does not block sign-in either', (tester) async {
    api.sendOtp = (_) => _failure(429, 'INTERNAL_ERROR', 'Rate limit exceeded, retry in 1 minute');
    await open(tester);
    await askForCode(tester, '9876543210');

    expect(find.textContaining(_unavailable), findsOneWidget);
    expect(find.textContaining('Rate limit exceeded'), findsNothing);

    await close(tester);
  });

  testWidgets('a review number is never sent to the server', (tester) async {
    api.sendOtp = _sms;
    await open(tester);
    await askForCode(tester, '7000000001');

    expect(api.requests, isEmpty);
    expect(find.textContaining(_unavailable), findsOneWidget);

    await close(tester);
  });

  testWidgets('going back returns to the number, and the next one is asked about afresh', (tester) async {
    api.sendOtp = _sms;
    await open(tester);
    await askForCode(tester, '9876543210');
    expect(find.text('Verify OTP'), findsOneWidget);

    await tester.tap(find.byIcon(Icons.arrow_back));
    await settle(tester);
    expect(find.text('Verify OTP'), findsNothing);

    // This time the server hands the new number to Firebase, and the code
    // sent to the old number is never offered for checking.
    api.sendOtp = _firebase;
    await askForCode(tester, '9812345678');
    expect(find.textContaining(_unavailable), findsOneWidget);
    expect(api.requests.last.data, {'phone': '+919812345678'});
    expect(api.paths.contains('verify-otp'), isFalse);

    await close(tester);
  });

  testWidgets('Resend asks the server again once the wait is over', (tester) async {
    api.sendOtp = _sms;
    await open(tester);
    await askForCode(tester, '9876543210');
    expect(find.text('Resend OTP'), findsNothing);

    await tester.pump(const Duration(seconds: 61));
    await tester.pump();
    expect(find.text('Resend OTP'), findsOneWidget);

    await tester.tap(find.text('Resend OTP'));
    await settle(tester);
    expect(api.paths, ['send-otp', 'send-otp']);
    expect(find.text('Resend code in 60s'), findsOneWidget);

    await close(tester);
  });
}
