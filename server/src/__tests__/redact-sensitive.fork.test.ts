import { describe, expect, it } from "vitest";
import { redactSensitive } from "../middleware/redact-sensitive.js";

// Fork: the key matcher also covers one-time codes, passcodes and compound names that upstream's exact list misses.
describe("redactSensitive key matcher", () => {
  it("redacts every passcode spelling, including camelCase passCode", () => {
    const input = { passCode: "a1", pass_code: "b2", PASSCODE: "c3", passcode: "d4", PassCode: "e5", keep: "ok" };
    expect(redactSensitive(input)).toEqual({
      passCode: "[REDACTED]",
      pass_code: "[REDACTED]",
      PASSCODE: "[REDACTED]",
      passcode: "[REDACTED]",
      PassCode: "[REDACTED]",
      keep: "ok",
    });
  });

  it("redacts bounded credential-code aliases while preserving ordinary fields", () => {
    const out = redactSensitive({
      code: "claim-code",
      authorization_code: "oauth-code",
      verificationCode: "verification-code",
      otp: "one-time-code",
      pin: "1234",
      state: "oauth-state",
      name: "Visible project name",
    }) as Record<string, unknown>;

    expect(out).toEqual({
      code: "[REDACTED]",
      authorization_code: "[REDACTED]",
      verificationCode: "[REDACTED]",
      otp: "[REDACTED]",
      pin: "[REDACTED]",
      state: "[REDACTED]",
      name: "Visible project name",
    });
  });

  it("redacts camelCase credential keys without hiding benign token metrics", () => {
    const out = redactSensitive({
      devicePrivateKeyPem: "private-key",
      githubToken: "github-token",
      clientSecret: "client-secret",
      accessToken: "access-token",
      privateKey: "private-key-short",
      connectionString: "postgres://user:password@example.test/database",
      connection_string: "postgres://user:password@example.test/other",
      monkey: "banana",
      tokenCount: 42,
    }) as Record<string, unknown>;

    expect(out).toEqual({
      devicePrivateKeyPem: "[REDACTED]",
      githubToken: "[REDACTED]",
      clientSecret: "[REDACTED]",
      accessToken: "[REDACTED]",
      privateKey: "[REDACTED]",
      connectionString: "[REDACTED]",
      connection_string: "[REDACTED]",
      monkey: "banana",
      tokenCount: 42,
    });
  });

  it("redacts provider-prefixed secrets and every nonempty plain binding", () => {
    const out = redactSensitive({
      payload: {
        adapterConfig: {
          env: {
            OPENAI_API_KEY: { type: "plain", value: "sk-must-not-reach-http-logs" },
            ANTHROPIC_TOKEN: { type: "plain", value: "token-secret" },
            DB_PASSWORD: { type: "plain", value: "database-secret" },
            SAFE_MODE: { type: "plain", value: "enabled" },
          },
        },
      },
    }) as {
      payload: { adapterConfig: { env: Record<string, unknown> } };
    };
    const env = out.payload.adapterConfig.env;

    expect(env.OPENAI_API_KEY).toBe("[REDACTED]");
    expect(env.ANTHROPIC_TOKEN).toBe("[REDACTED]");
    expect(env.DB_PASSWORD).toBe("[REDACTED]");
    expect(env.SAFE_MODE).toEqual({ type: "plain", value: "[REDACTED]" });
  });

  it("redacts an ambiguous bare `token` field because authentication routes use it for credentials", () => {
    const out = redactSensitive({ token: "next-page-cursor", limit: 20 }) as Record<string, unknown>;

    expect(out.token).toBe("[REDACTED]");
    expect(out.limit).toBe(20);
  });

  it("redacts hyphenated and compound passcode and verification-code keys", () => {
    const keys = [
      "pass-code", "Pass-Code", "PASS_CODE", "userPassCode", "one_time_passcode", "oneTimePasscode",
      "verification-code", "verification_code", "VerificationCode", "smsVerificationCode",
      "email-verification-code", "security-code", "user_password_hash", "newPass-word", "api-key",
    ];
    const out = redactSensitive(Object.fromEntries(keys.map((k) => [k, "v"]))) as Record<string, unknown>;
    for (const key of keys) expect(out[key], key).toBe("[REDACTED]");
  });

  it("does not over-redact harmless keys that only resemble credential words", () => {
    const input = {
      passport: "p", bypassMode: "b", barcode: "c", zipCode: "z", countryCode: "cc", encoder: "e",
      spinner: "s", stateName: "n", secretary: "y", tokenCount: 3, monkey: "m", keep: "ok",
    };
    expect(redactSensitive(input)).toEqual(input);
  });

  it("matches idtoken only at a word boundary", () => {
    const out = redactSensitive({
      id_token: "a", idToken: "b", "id-token": "c", IDToken: "d", userIdToken: "e", paidTokens: 2,
    }) as Record<string, unknown>;
    expect(out).toEqual({
      id_token: "[REDACTED]", idToken: "[REDACTED]", "id-token": "[REDACTED]", IDToken: "[REDACTED]",
      userIdToken: "[REDACTED]", paidTokens: 2,
    });
  });

  it("redacts whole-word mfa, totp, bearer, oauth-code, credentials and session id keys", () => {
    const keys = [
      "bearer", "Bearer", "bearerToken", "mfaCode", "mfa_code", "mfa-code", "totp", "TOTP", "userTotp",
      "twoFactorCode", "two_factor_code", "oauthCode", "oauth_code", "OAuthCode", "oAuthCode", "userOAuthCode",
      "o-auth-code", "mfaCodes", "mfa_codes", "twoFactorCodes", "two_factor_codes", "oauthCodes", "userOAuthCodes",
      "credentials", "credential",
      "sessionId", "session_id", "sid", "SID", "user_sid",
    ];
    const out = redactSensitive(Object.fromEntries(keys.map((k) => [k, "v"]))) as Record<string, unknown>;
    for (const key of keys) expect(out[key], key).toBe("[REDACTED]");
  });

  it("redacts compound one-time-code keys built on otp", () => {
    const keys = [
      "otp", "OTP", "otpCode", "otp_code", "otp-code", "OtpToken", "smsOtp", "emailOTP", "user_otp",
      "otp.value", "one_time_code", "oneTimeCode", "smsOneTimeCode",
    ];
    const out = redactSensitive(Object.fromEntries(keys.map((k) => [k, "v"]))) as Record<string, unknown>;
    for (const key of keys) expect(out[key], key).toBe("[REDACTED]");
  });

  it("keeps keys that only contain otp inside another word", () => {
    const input = { hotpath: "h", footprint: "f", hotPlate: "p", notpaid: "n", spotPrice: 4 };
    expect(redactSensitive(input)).toEqual(input);
  });

  it("keeps keys that only contain the short words inside another word", () => {
    const input = {
      side: "l", insider: "i", sidebar: "s", considerations: "c", totpal: "t", bearerish: "b", outside: "o",
    };
    expect(redactSensitive(input)).toEqual(input);
  });

  it("redacts compound and whole-word credential keys nested inside objects and arrays", () => {
    const out = redactSensitive({
      login: {
        "pass-code": "a",
        userPassCode: "b",
        profile: { one_time_passcode: "c", zipCode: "94110", passport: "visible" },
        mfa: { mfaCode: "m1", totp: "t1", twoFactorCode: "f1" },
      },
      steps: [
        { "verification-code": "d", paidTokens: 3 },
        { oauthCode: "o1", sessionId: "s1", sid: "s2", bearer: "b1", credentials: { user: "x" } },
        [{ zipCode: "10001", side: "left", considerations: "notes", totpal: "t" }],
      ],
    });

    expect(out).toEqual({
      login: {
        "pass-code": "[REDACTED]",
        userPassCode: "[REDACTED]",
        profile: { one_time_passcode: "[REDACTED]", zipCode: "94110", passport: "visible" },
        mfa: { mfaCode: "[REDACTED]", totp: "[REDACTED]", twoFactorCode: "[REDACTED]" },
      },
      steps: [
        { "verification-code": "[REDACTED]", paidTokens: 3 },
        {
          oauthCode: "[REDACTED]", sessionId: "[REDACTED]", sid: "[REDACTED]", bearer: "[REDACTED]",
          credentials: "[REDACTED]",
        },
        [{ zipCode: "10001", side: "left", considerations: "notes", totpal: "t" }],
      ],
    });
  });

  it("still redacts validToken through the existing token segment rule, like githubToken", () => {
    expect((redactSensitive({ validToken: "v" }) as Record<string, unknown>).validToken).toBe("[REDACTED]");
  });
});
