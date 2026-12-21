# Changelog

## 1.5.0

### Features

* Passkey (WebAuthn) support:
    * New types: `I_PasskeySummary`, `I_PasskeyRegistrationOptions`,
      `I_PasskeyAuthenticationOptions`, `I_WebAuthnAttestationResponse`,
      `I_WebAuthnAssertionResponse`, `I_PasskeyVerification`.
    * New methods:
        * `getPasskeyRegistrationOptions()` — ceremony options for enrolling
          (`POST /auth/passkey/register/options`)
        * `createPasskey(name, attestation)` — completes enrollment
          (`POST /auth/passkey/register/verify`)
        * `listPasskeys()` (`GET /auth/passkey/list`)
        * `renamePasskey(id, name)` (`PATCH /auth/passkey/:id`)
        * `removePasskey(id)` (`DELETE /auth/passkey/:id`)
        * `getPasskeyAuthenticationOptions(username?)` — sign-in ceremony
          options; returns `null` on `404 NO_PASSKEYS`
          (`POST /auth/passkey/authn/options`)
        * `verifyPasskey(assertion, username?)` — verifies the assertion and
          returns a short-lived `loginToken`
          (`POST /auth/passkey/authn/verify`)
        * `loginWithPasskeyToken(passkeyLoginToken)` — exchanges the token
          for a JWT session like `login()`
        * `loginWithPasskey(assertion, username?)` — one-call convenience
          combining `verifyPasskey` + `loginWithPasskeyToken`
    * `I_UserEntry.passkeyCount?: number` — only populated by
      `GET /users/whoami`.
    * The WebAuthn browser ceremonies (`startRegistration` /
      `startAuthentication` from `@simplewebauthn/browser`) stay in the UI
      layer; the package remains HTTP-only and isomorphic with no new
      runtime dependencies.
    * Requires a doc-pouch server with passkey support (the
      `feature/passkeys` branch). Servers with passkey support disabled
      answer `503` on every passkey endpoint; older servers without the
      feature answer `404`.
* Anonymous-structure allowlist endpoints for anonymous document creation
  (see the doc-pouch server's anonymous-structures feature):
    * `listAnonymousStructures()`, `setAnonymousAllowed(type, subType)`,
      `removeAnonymousAllowed(type, subType)`
    * New types `I_AnonymousStructureEntry` / `I_ProtectedStructureEntry`
      and protected-structure methods (`listProtectedStructures`,
      `setProtectedStructure`, `removeProtectedStructure`)
    * `I_DocumentCreation.anonymous?: boolean`
    * `I_StructureCreation` / `I_StructureUpdate` now carry the `type` /
      `subType` fields required by the server schemas
* First-class API-key authentication (`docpouch_key_...` tokens).

### Notes

* `request()` errors now additionally carry the numeric HTTP status as an
  `error.status` property (the message is unchanged), so callers can branch
  on documented status codes without parsing strings.
