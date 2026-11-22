import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';

import '../../../core/api/api_client.dart';

/// How the server wants a number verified. The app asks before every code,
/// so the academy can move sign-in between its own SMS provider and Firebase
/// without a new build.
sealed class OtpDelivery {
  const OtpDelivery();
}

/// The server has sent the code itself. It is checked with
/// [ServerOtpService.verify], and another may be requested after
/// [resendAfter] seconds.
class SmsDelivery extends OtpDelivery {
  final int resendAfter;
  const SmsDelivery(this.resendAfter);
}

/// Verify on the device with Firebase, exactly as before the server could
/// send codes.
class FirebaseDelivery extends OtpDelivery {
  const FirebaseDelivery();
}

/// The server will not send this number another code yet. [message] is the
/// server's own wording, which says how long to wait.
class OtpRefused implements Exception {
  final String message;
  const OtpRefused(this.message);

  @override
  String toString() => message;
}

/// Sign-in codes sent and checked by our own API.
class ServerOtpService {
  ServerOtpService._();

  static const _fallbackResendAfter = 60;

  // How long the app waits to be told how to verify a number. The server gives
  // its SMS provider ten seconds before answering "firebase" itself, so an
  // answer that has not come by now is not coming in time to be useful.
  static const _patience = Duration(seconds: 15);

  /// Tests point this at a fake API, so the sign-in screen can be driven
  /// without a server. The app itself never sets it.
  @visibleForTesting
  static Dio? debugDio;

  static Dio _client(Dio? given) => given ?? debugDio ?? ApiClient.dio;

  /// Asks the server how [phoneE164] is to be verified.
  ///
  /// Only one answer stops the user: the server refusing this *number* for
  /// asking too often ([OtpRefused]). Everything else that goes wrong (no
  /// network, a server error, a reply this build cannot read, the per-network
  /// request limit a whole classroom shares, a server too slow to answer within
  /// [patience]) comes back as [FirebaseDelivery], because Firebase does not
  /// depend on our server and a problem here must never be what keeps a
  /// student out.
  static Future<OtpDelivery> request(
    String phoneE164, {
    Dio? dio,
    Duration patience = _patience,
  }) async {
    try {
      final res = await _client(dio)
          .post<dynamic>('/api/v1/auth/send-otp', data: {'phone': phoneE164})
          .timeout(patience);
      return interpret(res.data);
    } on DioException catch (e) {
      if (e.response?.statusCode == 429 && errorCode(e) == 'OTP_RATE_LIMITED') {
        throw OtpRefused(
          _serverMessage(e) ?? 'Please wait a little before requesting another code.',
        );
      }
      return const FirebaseDelivery();
    } catch (_) {
      return const FirebaseDelivery();
    }
  }

  /// Reads the body of a `/send-otp` answer. Anything that is not clearly
  /// "we sent an SMS" means Firebase.
  static OtpDelivery interpret(Object? body) {
    if (body is! Map) return const FirebaseDelivery();
    final data = body['data'];
    if (body['success'] != true || data is! Map || data['method'] != 'sms') {
      return const FirebaseDelivery();
    }
    final wait = data['resendAfter'];
    return SmsDelivery(wait is int && wait > 0 ? wait : _fallbackResendAfter);
  }

  /// Checks the code the user typed. Returns the session the API issues (the
  /// same `data` object as the Firebase route: `accessToken` and `user`), and
  /// throws the [DioException] otherwise; [describe] words it for the user.
  static Future<Map<String, dynamic>> verify({
    required String phoneE164,
    required String code,
    Dio? dio,
  }) async {
    final res = await _client(dio).post<Map<String, dynamic>>(
      '/api/v1/auth/verify-otp',
      data: {'phone': phoneE164, 'otp': code},
    );
    return res.data!['data'] as Map<String, dynamic>;
  }

  /// The API's error code for a failed call, if it sent one.
  static String? errorCode(DioException e) {
    final error = _errorBody(e);
    final code = error?['code'];
    if (code is String) return code;
    // ApiClient's interceptor moves the code here when it rewrites the error.
    final rewritten = e.error;
    return rewritten is String ? rewritten : null;
  }

  /// What to tell the user about a failed code, or null when the failure is
  /// not one of ours and the caller's usual wording applies.
  static String? describe(DioException e) {
    switch (errorCode(e)) {
      case 'INVALID_OTP':
        return 'That code is not correct, or it has expired. Check it or request a new one.';
      case 'OTP_ATTEMPTS_EXCEEDED':
        return 'Too many wrong codes. Request a new one.';
      case 'OTP_RATE_LIMITED':
        return _serverMessage(e) ?? 'Please wait a little before requesting another code.';
      default:
        return null;
    }
  }

  static Map<dynamic, dynamic>? _errorBody(DioException e) {
    final data = e.response?.data;
    if (data is Map && data['error'] is Map) return data['error'] as Map;
    return null;
  }

  static String? _serverMessage(DioException e) {
    final message = _errorBody(e)?['message'];
    return message is String && message.isNotEmpty ? message : null;
  }
}
