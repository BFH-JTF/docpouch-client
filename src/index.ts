import {io, Socket} from "socket.io-client";
import packetJson from '../package.json'

/**
 * Client for interacting with docPouch API.
 * Supports JWT and OIDC authentication with comprehensive logout capabilities.
 * Provides event emitter functionality for logout events.
 */
export default class docPouchClient {
    /**
     * The base URL of the server.
     *
     * @type {string}
     */
    baseUrl: string;
    /**
     * The port number to use for HTTP and WebSocket connections when the
     * base URL does not already include an explicit port. Stored from
     * the constructor argument so the {@link request} method can
     * build full URLs (e.g. for the OIDC dynamic client registration
     * endpoint at `/oidc/reg`) even when the caller passes a host
     * without a port. A port that already appears in the base URL
     * takes precedence.
     *
     * @type {number}
     */
    port: number;
    /**
     * Socket.IO socket instance for real-time communication with the server.
     *
     * @type {Socket}
     */
    socket: Socket;
    /**
     * Callback function to handle socket events.
     *
     * @type {(event: I_EventString, data: I_WsMessage) => void}
     */
    callbackFunction;
    /**
     * Flag indicating whether real-time synchronization is enabled.
     *
     * @type {boolean}
     */
    realTimeSync: boolean = false;
    /**
     * Authentication token used to authorize requests.
     *
     * @private
     * @type {string | null}
     */
    private authToken: string | null = null;
    private oidcConfig: I_OidcConfig | null = null;
    private oidcAccessToken: string | null = null;
    private oidcRefreshToken: string | null = null;
    private oidcIdToken: string | null = null;
    private oidcTokenExpiry: number = 0;
    private codeVerifier: string | null = null;
    private oidcState: string | null = null;
    private authMethod: 'jwt' | 'oidc' | 'apiKey' | 'none' = 'none';
    /**
     * Where the OIDC session copy is persisted ('memory' keeps tokens
     * in this instance only and never touches localStorage/sessionStorage).
     */
    private sessionPersistence: I_SessionPersistence = 'local';
    /**
     * Serialized OIDC session copy used when `sessionPersistence` is
     * 'memory' (no Web Storage is involved in that mode).
     */
    private memoryOidcSession: string | null = null;
    /**
     * Flag indicating whether a connection attempt is in progress.
     *
     * @private
     * @type {boolean}
     */
    private connectionInProgress = false;

    /**
     * Event emitter for logout events
     */
    private events: {
        [key: string]: (() => void) | undefined;
    } = {};

    /**
     * Creates an instance of docPouchClient.
     *
     * @param {string} host - The base URL for the server. May be a bare
     *   host (`http://localhost`), a host with an explicit port
     *   (`http://localhost:3030`), or a full URL with a path. When the
     *   value does not already contain a port number, the supplied
     *   `port` argument is appended to every HTTP request built by
     *   {@link request} (in addition to the WebSocket connection).
     * @param {number} [port=80] - The port number to use when the
     *   `host` does not already specify one (default is 80).
     * @param {(event: I_EventString, data: I_WsMessage) => void} [callback] - Optional callback function for socket events.
     * @param {I_DocPouchClientOptions} [options] - Optional client options. Currently supports
     *   `persistSession`, which controls where the OIDC session (including the
     *   refresh token) is persisted: `'local'` (default, localStorage, backward
     *   compatible), `'session'` (tab-scoped sessionStorage, cleared when the
     *   browser closes) or `'memory'` (no persistence; a page reload requires a
     *   full re-login).
     */
    constructor(host: string, port: number = 80, callback?: (event: I_EventString, data: I_WsMessage) => void, options?: I_DocPouchClientOptions) {
        if (options?.persistSession !== undefined) {
            this.setSessionPersistence(options.persistSession);
        }
        this.baseUrl = host;
        this.port = port;
        const socketUrl = host.includes('://') ? host : `https://${host}`;
        const socketUrlWithPort = socketUrl.includes(':') && !socketUrl.endsWith(':')
            ? socketUrl
            : `${socketUrl}:${port}`;

        console.log(`Initializing Socket.IO with URL: ${socketUrlWithPort}, path: /socket.io`);

        this.socket = io(`${socketUrlWithPort}`, {
            autoConnect: false,
            transports: ['websocket'],  // Try websocket only first
            reconnection: true,
            reconnectionAttempts: 5,
            reconnectionDelay: 1000,
            forceNew: true,  // Force a new connection
            auth: {
                token: null  // Will be set later
            },
            path: '/socket.io'
        });

        this.callbackFunction = callback;

        this.setupPermanentSocketListeners();
    }

    /**
     * Sets the real-time synchronization status.
     *
     * @param {boolean} newRealTimeSync - The new real-time sync setting (true/false).
     */
    setRealTimeSync(newRealTimeSync: boolean) {
        console.log(`Setting realtime sync to: ${newRealTimeSync}. Current setting: ${this.realTimeSync}`);

        // Skip if the setting isn't changing
        if (newRealTimeSync === this.realTimeSync) {
            console.log("Realtime sync setting unchanged, skipping");
            return;
        }

        this.realTimeSync = newRealTimeSync;

        if (newRealTimeSync && (this.authToken || this.oidcAccessToken)) {
            console.log("Activating realtime updates");

            // Ensure we're not in the middle of another connection attempt
            if (this.connectionInProgress) {
                console.log("Connection already in progress, waiting before initializing");
                setTimeout(() => this.initWebSocket(), 500);
            } else {
                this.initWebSocket();
            }
        } else if (!newRealTimeSync) {
            console.log("Deactivating realtime updates");
            if (this.socket.connected) {
                console.log("Disconnecting socket");
                this.socket.disconnect();
            }
        }
    }

    // User Administration Endpoints
    /**
     * Authenticates a user and stores the returned token for subsequent requests.
     *
     * @param {I_UserLogin} credentials - Username and password credentials.
     * @returns {Promise<I_LoginResponse | null>} Login payload when successful, otherwise null.
     */
    async login(credentials: I_UserLogin): Promise<I_LoginResponse | null> {
        const response = await this.request<I_LoginResponse>('/users/login', 'POST', credentials, false);
        if (response.token) {
            this.authToken = response.token;
            this.authMethod = 'jwt';

            // Reconnect websocket with new token if realtime sync is enabled
            if (this.realTimeSync) {
                this.initWebSocket();
            }

            return {
                _id: response._id,
                token: response.token,
                isAdmin: response.isAdmin,
                userName: response.userName,
                expiresIn: response.expiresIn
            };
        }
        return null;
    }

    /**
     * Redeems a short-lived passkey login token for a JWT session.
     *
     * The token is issued by {@link verifyPasskey} (single-use, valid for
     * roughly 120 seconds) and is exchanged exactly like a password
     * login: the returned JWT is stored as the client's auth token, the
     * auth method switches to 'jwt' and the websocket is reconnected
     * when real-time sync is enabled.
     *
     * Endpoint: POST /users/login with `{ passkeyLoginToken }` (instead
     * of name/password). No prior authentication is required.
     *
     * @param {string} passkeyLoginToken - The `loginToken` from a
     *   verified passkey sign-in ceremony (see {@link verifyPasskey}).
     * @returns {Promise<I_LoginResponse | null>} Login payload when successful, otherwise null.
     * @throws {Error} "API error: 401" when the token is unknown, tampered
     *   with, expired or already redeemed.
     */
    async loginWithPasskeyToken(passkeyLoginToken: string): Promise<I_LoginResponse | null> {
        const response = await this.request<I_LoginResponse>('/users/login', 'POST', { passkeyLoginToken }, false);
        if (response.token) {
            this.authToken = response.token;
            this.authMethod = 'jwt';

            // Reconnect websocket with new token if realtime sync is enabled
            if (this.realTimeSync) {
                this.initWebSocket();
            }

            return {
                _id: response._id,
                token: response.token,
                isAdmin: response.isAdmin,
                userName: response.userName,
                expiresIn: response.expiresIn
            };
        }
        return null;
    }

    /**
     * Retrieves all users visible to the authenticated user.
     *
     * @returns {Promise<I_UserEntry[]>} A list of user entries.
     */
    async listUsers(): Promise<I_UserEntry[]> {
        return await this.request<I_UserEntry[]>('/users/list', 'GET');
    }

    /**
     * Updates a user by ID.
     *
     * @param {string} userID - The ID of the user to update.
     * @param {I_UserUpdate} userData - Partial user fields to update.
     * @returns {Promise<void>}
     */
    async updateUser(userID: string, userData: I_UserUpdate): Promise<void> {
        await this.request<void>(`/users/update/${userID}`, 'PATCH', userData);
    }

    /**
     * Creates a new user.
     *
     * @param {I_UserCreation} userData - Data used to create the user.
     * @returns {Promise<I_UserDisplay>} The created user payload returned by the API.
     */
    async createUser(userData: I_UserCreation): Promise<I_UserDisplay> {
        return await this.request<I_UserDisplay>('/users/create', 'POST', userData);
    }

    /**
     * Removes a user by ID.
     *
     * @param {string} userID - The ID of the user to remove.
     * @returns {Promise<void>}
     */
    async removeUser(userID: string): Promise<void> {
        await this.request<void>(`/users/remove/${userID}`, 'DELETE');
    }

    // Document Management Endpoints
    /**
     * Creates a new document.
     *
     * @param {I_DocumentEntry} document - The document payload to create.
     * @returns {Promise<I_DocumentEntry>} The created document.
     */
    async createDocument(document: I_DocumentEntry): Promise<I_DocumentEntry> {
        return await this.request<I_DocumentEntry>('/docs/create', 'POST', document);
    }

    /**
     * Retrieves all documents visible to the authenticated user.
     *
     * @returns {Promise<I_DocumentEntry[]>} A list of document entries.
     */
    async listDocuments(): Promise<I_DocumentEntry[]> {
        return await this.request<I_DocumentEntry[]>('/docs/list', 'GET');
    }

    /**
     * Fetches documents matching a query object.
     *
     * @param {I_DocumentQuery} queryObject - Query fields used for filtering.
     * @returns {Promise<I_DocumentEntry[]>} Matching documents.
     */
    async fetchDocuments(queryObject: I_DocumentQuery): Promise<I_DocumentEntry[]> {
        return await this.request<I_DocumentEntry[]>(`/docs/fetch/`, 'POST', queryObject);
    }

    /**
     * Updates a document by ID.
     *
     * @param {string} documentID - The ID of the document to update.
     * @param {I_DocumentEntry} documentData - Updated document payload.
     * @returns {Promise<void>}
     */
    async updateDocument(documentID: string, documentData: I_DocumentEntry): Promise<void> {
        await this.request<void>(`/docs/update/${documentID}`, 'PATCH', documentData);
    }

    /**
     * Removes a document by ID.
     *
     * @param {string} documentID - The ID of the document to remove.
     * @returns {Promise<void>}
     */
    async removeDocument(documentID: string): Promise<void> {
        await this.request<void>(`/docs/remove/${documentID}`, 'DELETE');
    }

    // Data Structure Endpoints
    /**
     * Creates a new data structure.
     *
     * @param {I_StructureCreation} structure - Data structure payload to create.
     * @returns {Promise<I_DataStructure>} The created data structure.
     */
    async createStructure(structure: I_StructureCreation): Promise<I_DataStructure> {
        return await this.request<I_DataStructure>('/structures/create', 'POST', structure);
    }

    /**
     * Retrieves all data structures.
     *
     * @returns {Promise<I_DataStructure[]>} A list of data structures.
     */
    async getStructures(): Promise<I_DataStructure[]> {
        return await this.request<I_DataStructure[]>('/structures/list', 'GET');
    }

    /**
     * Updates a data structure by ID.
     *
     * @param {string} structureID - The ID of the structure to update.
     * @param {I_DataStructure} structureData - Updated structure payload.
     * @returns {Promise<void>}
     */
    async updateStructure(structureID: string, structureData: I_DataStructure): Promise<void> {
        await this.request<void>(`/structures/update/${structureID}`, 'PATCH', structureData);
    }

    /**
     * Removes a data structure by ID.
     *
     * @param {string} structureID - The ID of the structure to remove.
     * @returns {Promise<void>}
     */
    async removeStructure(structureID: string): Promise<void> {
        await this.request<void>(`/structures/remove/${structureID}`, 'DELETE');
    }

    // Structure access control endpoints (anonymous allowlist & protected structures)
    /**
     * Lists all structures that are allowlisted for anonymous document creation.
     *
     * Endpoint: GET /structures/anonymous/list. Available to any
     * authenticated user.
     *
     * @returns {Promise<I_AnonymousStructureEntry[]>} All allowlist entries.
     */
    async listAnonymousStructures(): Promise<I_AnonymousStructureEntry[]> {
        return await this.request<I_AnonymousStructureEntry[]>('/structures/anonymous/list', 'GET');
    }

    /**
     * Adds a structure (type/subType) to the anonymous allowlist. Idempotent:
     * setting an existing entry returns the stored entry unchanged.
     *
     * Endpoint: POST /structures/anonymous/set. Requires admin privileges.
     *
     * @param {number} type - The structure type.
     * @param {number} subType - The structure sub type.
     * @returns {Promise<I_AnonymousStructureEntry>} The stored allowlist entry.
     * @throws {Error} "API error: 401" when privileges are insufficient.
     * @throws {Error} "API error: 400/403" for invalid payloads.
     */
    async setAnonymousAllowed(type: number, subType: number): Promise<I_AnonymousStructureEntry> {
        return await this.request<I_AnonymousStructureEntry>('/structures/anonymous/set', 'POST', { type, subType });
    }

    /**
     * Removes a structure (type/subType) from the anonymous allowlist.
     *
     * Endpoint: DELETE /structures/anonymous/remove. Requires admin privileges.
     *
     * @param {number} type - The structure type.
     * @param {number} subType - The structure sub type.
     * @returns {Promise<{removed: number}>} The number of removed entries.
     * @throws {Error} "API error: 401" when privileges are insufficient.
     */
    async removeAnonymousAllowed(type: number, subType: number): Promise<{ removed: number }> {
        return await this.request<{ removed: number }>('/structures/anonymous/remove', 'DELETE', { type, subType });
    }

    /**
     * Lists all protected structure rules.
     *
     * Endpoint: GET /structures/protected/list. Available to any
     * authenticated user.
     *
     * @returns {Promise<I_ProtectedStructureEntry[]>} All protection rules.
     */
    async listProtectedStructures(): Promise<I_ProtectedStructureEntry[]> {
        return await this.request<I_ProtectedStructureEntry[]>('/structures/protected/list', 'GET');
    }

    /**
     * Creates or updates a protected structure rule. Idempotent: setting an
     * existing (type, subType) pair updates its minRole.
     *
     * Endpoint: POST /structures/protected/set. Requires super-admin privileges.
     *
     * @param {number} type - The structure type.
     * @param {number} subType - The structure sub type.
     * @param {I_ProtectionRole} minRole - Lowest role that may create, change
     *   or remove documents of this structure ('member' is rejected by the server).
     * @returns {Promise<I_ProtectedStructureEntry>} The stored protection rule.
     * @throws {Error} "API error: 401" when privileges are insufficient.
     * @throws {Error} "API error: 400/403" for invalid payloads.
     */
    async setProtectedStructure(type: number, subType: number, minRole: I_ProtectionRole): Promise<I_ProtectedStructureEntry> {
        return await this.request<I_ProtectedStructureEntry>('/structures/protected/set', 'POST', { type, subType, minRole });
    }

    /**
     * Removes a protected structure rule.
     *
     * Endpoint: DELETE /structures/protected/remove. Requires super-admin privileges.
     *
     * @param {number} type - The structure type.
     * @param {number} subType - The structure sub type.
     * @returns {Promise<{removed: number}>} The number of removed rules.
     * @throws {Error} "API error: 401" when privileges are insufficient.
     */
    async removeProtectedStructure(type: number, subType: number): Promise<{ removed: number }> {
        return await this.request<{ removed: number }>('/structures/protected/remove', 'DELETE', { type, subType });
    }

    // Passkey (WebAuthn) Endpoints
    // The WebAuthn browser ceremonies themselves (navigator.credentials
    // create/get, wrapped by @simplewebauthn/browser's startRegistration/
    // startAuthentication) are run by the UI layer. This package is HTTP-only
    // and isomorphic: it fetches the ceremony options, passes the ceremony
    // results through to the server and manages enrolled passkeys.
    /**
     * Fetches the WebAuthn ceremony options for registering a new passkey
     * for the signed-in user.
     *
     * Endpoint: POST /auth/passkey/register/options. Requires an
     * authenticated user; the request body is ignored by the server.
     *
     * The returned object is a plain JSON
     * `PublicKeyCredentialCreationOptionsJSON`. Pass it as `optionsJSON`
     * to @simplewebauthn/browser's `startRegistration({ optionsJSON })`
     * and hand the resulting attestation to {@link createPasskey}.
     *
     * @returns {Promise<I_PasskeyRegistrationOptions>} The ceremony
     *   options (guaranteed to contain a `challenge` string).
     * @throws {Error} "API error: 401" when not authenticated.
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server (versions without passkey support answer 404).
     */
    async getPasskeyRegistrationOptions(): Promise<I_PasskeyRegistrationOptions> {
        return await this.request<I_PasskeyRegistrationOptions>('/auth/passkey/register/options', 'POST', {});
    }

    /**
     * Completes passkey enrollment by verifying the attestation response
     * produced by @simplewebauthn/browser's `startRegistration()`.
     *
     * Endpoint: POST /auth/passkey/register/verify. Requires an
     * authenticated user. Pairs with
     * {@link getPasskeyRegistrationOptions}: options → `startRegistration()`
     * → this method.
     *
     * @param {string} name - Human-readable display name for the passkey
     *   (e.g. "Work Laptop").
     * @param {I_WebAuthnAttestationResponse} attestation - The output of
     *   `startRegistration()`, passed through unchanged.
     * @returns {Promise<I_PasskeySummary>} The stored passkey summary.
     * @throws {Error} "API error: 409" when the credential is already
     *   registered.
     * @throws {Error} "API error: 400/401" when verification fails (e.g.
     *   stale or redeemed challenge, malformed attestation).
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server.
     */
    async createPasskey(name: string, attestation: I_WebAuthnAttestationResponse): Promise<I_PasskeySummary> {
        const response = await this.request<{ ok: boolean; passkey: I_PasskeySummary }>(
            '/auth/passkey/register/verify', 'POST', { name, attResp: attestation });
        return response.passkey;
    }

    /**
     * Lists the signed-in user's passkeys as client-safe summaries.
     *
     * Endpoint: GET /auth/passkey/list. Requires an authenticated user.
     * The server never sends key material (`publicKey`, `credentialID`),
     * only the metadata of {@link I_PasskeySummary}.
     *
     * @returns {Promise<I_PasskeySummary[]>} All passkeys of the current user.
     * @throws {Error} "API error: 401" when not authenticated.
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server.
     */
    async listPasskeys(): Promise<I_PasskeySummary[]> {
        return await this.request<I_PasskeySummary[]>('/auth/passkey/list', 'GET');
    }

    /**
     * Renames one of the signed-in user's passkeys.
     *
     * Endpoint: PATCH /auth/passkey/:id. Requires an authenticated user;
     * only the owner of a passkey may rename it.
     *
     * @param {string} id - The `_id` of the passkey (see {@link listPasskeys}).
     * @param {string} name - The new display name.
     * @returns {Promise<I_PasskeySummary>} The updated passkey summary.
     * @throws {Error} "API error: 404" when the passkey does not exist or
     *   belongs to another user.
     * @throws {Error} "API error: 401" when not authenticated.
     * @throws {Error} "API error: 400" when the name is missing or invalid.
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server.
     */
    async renamePasskey(id: string, name: string): Promise<I_PasskeySummary> {
        const response = await this.request<{ ok: boolean; passkey: I_PasskeySummary }>(
            `/auth/passkey/${id}`, 'PATCH', { name });
        return response.passkey;
    }

    /**
     * Removes one of the signed-in user's passkeys.
     *
     * Endpoint: DELETE /auth/passkey/:id. Requires an authenticated user;
     * only the owner of a passkey may remove it.
     *
     * @param {string} id - The `_id` of the passkey (see {@link listPasskeys}).
     * @returns {Promise<void>} Resolves on success (the server answers
     *   `{ ok: true }`).
     * @throws {Error} "API error: 404" when the passkey does not exist or
     *   belongs to another user.
     * @throws {Error} "API error: 401" when not authenticated.
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server.
     */
    async removePasskey(id: string): Promise<void> {
        await this.request<void>(`/auth/passkey/${id}`, 'DELETE');
    }

    /**
     * Fetches the WebAuthn ceremony options for signing in with a passkey.
     *
     * Endpoint: POST /auth/passkey/authn/options. No authentication is
     * required.
     *
     * Without a username the options describe a discoverable ceremony
     * (no `allowCredentials`), letting the user pick any passkey for
     * this origin. With a username the ceremony is bound to that
     * account (`allowCredentials` lists its credentials).
     *
     * A `null` return is the documented "no passkeys" answer
     * (HTTP 404 with error code `NO_PASSKEYS`) and should make the UI
     * fall back to password sign-in.
     *
     * @param {string} [username] - Optional account name to bind the
     *   ceremony to.
     * @returns {Promise<I_PasskeyAuthenticationOptions | null>} The
     *   ceremony options (guaranteed to contain a `challenge` string),
     *   or `null` when the named account has no passkeys enrolled (or
     *   the username is unknown).
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server (versions without passkey support answer 404).
     */
    async getPasskeyAuthenticationOptions(username?: string): Promise<I_PasskeyAuthenticationOptions | null> {
        try {
            return await this.request<I_PasskeyAuthenticationOptions>(
                '/auth/passkey/authn/options', 'POST', username ? { username } : {}, false);
        } catch (error) {
            // 404 NO_PASSKEYS is the only documented 404 of this endpoint
            // and means "no passkeys for this account": surface it as null
            // so callers can fall back to password sign-in. The numeric
            // status is attached to the error by request().
            if ((error as Error & { status?: number })?.status === 404) return null;
            throw error;
        }
    }

    /**
     * Verifies a passkey sign-in assertion and returns a short-lived,
     * single-purpose login token.
     *
     * Endpoint: POST /auth/passkey/authn/verify. No authentication is
     * required. The assertion is the output of @simplewebauthn/browser's
     * `startAuthentication()`, passed through unchanged.
     *
     * When the ceremony options were fetched with a username, the same
     * username MUST be passed here — the server rejects a mismatched
     * username/credential pairing with 401.
     *
     * The returned `loginToken` is valid for roughly 120 seconds and can
     * be redeemed exactly once: for a JWT session via
     * {@link loginWithPasskeyToken}, or — in the OIDC flow — posted as
     * `__passkey_login` to the OIDC interaction URL.
     *
     * @param {I_WebAuthnAssertionResponse} assertion - The output of
     *   `startAuthentication()`.
     * @param {string} [username] - The account name the ceremony was
     *   fetched for (see {@link getPasskeyAuthenticationOptions}).
     * @returns {Promise<I_PasskeyVerification>} The verification result
     *   containing the `loginToken` to exchange.
     * @throws {Error} "API error: 400" when there is no active challenge
     *   or it was already redeemed.
     * @throws {Error} "API error: 401" when the ceremony fails or the
     *   credentials do not belong to the named account.
     * @throws {Error} "API error: 503" when passkey support is disabled
     *   on the server.
     */
    async verifyPasskey(assertion: I_WebAuthnAssertionResponse, username?: string): Promise<I_PasskeyVerification> {
        return await this.request<I_PasskeyVerification>(
            '/auth/passkey/authn/verify', 'POST', username ? { username, assertion } : { assertion }, false);
    }

    /**
     * One-call passkey sign-in: verifies the assertion and immediately
     * exchanges the returned login token for a JWT session.
     *
     * Combines {@link verifyPasskey} and {@link loginWithPasskeyToken}.
     * The WebAuthn ceremony itself is not part of this package
     * (isomorphic HTTP-only client): run
     * `startAuthentication({ optionsJSON })` from @simplewebauthn/browser
     * with the options from {@link getPasskeyAuthenticationOptions} and
     * pass its result here.
     *
     * @param {I_WebAuthnAssertionResponse} assertion - The output of
     *   `startAuthentication()`.
     * @param {string} [username] - The account name the ceremony was
     *   fetched for (see {@link getPasskeyAuthenticationOptions}).
     * @returns {Promise<I_LoginResponse | null>} Login payload when successful, otherwise null.
     * @throws {Error} Any status documented for {@link verifyPasskey}
     *   (400/401/503) and {@link loginWithPasskeyToken} (401).
     */
    async loginWithPasskey(assertion: I_WebAuthnAssertionResponse, username?: string): Promise<I_LoginResponse | null> {
        const verification = await this.verifyPasskey(assertion, username);
        return await this.loginWithPasskeyToken(verification.loginToken);
    }

    /**
     * Sets or clears the authentication token used for API and WebSocket auth.
     *
     * @param {string | null} token - Bearer token to use, or null to clear it.
     */
    setToken(token: string | null): void {
        console.log("Setting token to:", token ? "***token***" : "null");

        this.authMethod = token ? 'jwt' : 'none';
        const tokenChanged = this.authToken !== token;
        this.authToken = token;
        if (!token) this.clearOidcTokens();

        if (!tokenChanged) {
            console.log("Token unchanged, no need to reconnect");
            return;
        }

        // If we have a new token and realtime sync is enabled
        if (token && this.realTimeSync) {
            console.log("New token set, will initialize WebSocket");

            // Ensure any existing connection is closed first
            if (this.socket.connected) {
                console.log("Disconnecting existing socket before reconnecting with new token");
                this.socket.disconnect();
            }

            // Wait a moment for the disconnect to complete
            setTimeout(() => {
                console.log("Initializing WebSocket with new token");
                this.initWebSocket();
            }, 300);
        }
        // If token was cleared or realtime sync is disabled
        else if (this.socket.connected) {
            console.log("Token cleared or realtime sync disabled, disconnecting");
            this.socket.disconnect();
        }
    }

    /**
     * Sets or clears a docPouch API key used as the Bearer credential.
     *
     * This is the first-class authentication method for headless tools
     * and server-to-server callers: keys look like
     * `docpouch_key_<72 hex chars>` and are minted per user
     * (`POST /api-keys/create`). Unlike {@link setToken}, the active
     * auth method is reported as 'apiKey' instead of being mislabeled
     * as 'jwt'. In the browser the key is persisted under the
     * `apiKey` localStorage key so {@link initAuth} can restore it.
     *
     * @param {string | null} key - API key to use, or null to clear it.
     */
    setApiKey(key: string | null): void {
        this.authMethod = key ? 'apiKey' : 'none';
        const keyChanged = this.authToken !== key;
        this.authToken = key;

        if (typeof window !== 'undefined' && window.localStorage) {
            if (key) {
                localStorage.setItem('apiKey', key);
                this.persistAuthMethod('apiKey');
            } else {
                localStorage.removeItem('apiKey');
                if (localStorage.getItem('authMethod') === 'apiKey') {
                    localStorage.removeItem('authMethod');
                }
            }
        }

        if (!key) this.clearOidcTokens();

        if (!keyChanged) {
            return;
        }

        // If we have a new key and realtime sync is enabled
        if (key && this.realTimeSync) {
            // Ensure any existing connection is closed first
            if (this.socket.connected) {
                this.socket.disconnect();
            }

            // Wait a moment for the disconnect to complete
            setTimeout(() => {
                this.initWebSocket();
            }, 300);
        }
        // If the key was cleared or realtime sync is disabled
        else if (this.socket.connected) {
            this.socket.disconnect();
        }
    }

    /**
     * Returns the package version of this client.
     *
     * @returns {string} The semantic version string.
     */
    getVersion() {
        return packetJson.version;
    }

    /**
     * Logs socket diagnostics and attempts a reconnect when possible.
     *
     * @returns {void}
     */
    debugSocketConnection(): void {
        console.log("Socket connection debug info:");
        console.log("- Connected:", this.socket.connected);
        console.log("- Socket ID:", this.socket.id);
        console.log("- Auth token present:", !!this.authToken, "(method:", this.authMethod + ")");
        console.log("- OIDC access token present:", !!this.oidcAccessToken);
        console.log("- Connection in progress:", this.connectionInProgress);
        console.log("- Realtime sync enabled:", this.realTimeSync);
        console.log("- Socket options:", this.socket.io.opts);

        const activeToken = this.authMethod === 'oidc' ? this.oidcAccessToken : this.authToken;
        // Try to force reconnection
        if (!this.socket.connected && activeToken && this.realTimeSync) {
            console.log("Attempting to force reconnection...");
            this.socket.auth = {token: activeToken};
            this.socket.connect();
        }
    }

    // OIDC Authentication Methods

    /**
     * Sets the OIDC configuration to use for the callback and token exchange.
     * Call this before {@link handleOidcCallback} if the client was freshly
     * instantiated after a page reload (the config is otherwise only set
     * internally by {@link loginWithOidc} before the redirect).
     *
     * @param {I_OidcConfig} config - OIDC provider configuration.
     */
    setOidcConfig(config: I_OidcConfig): void {
        this.oidcConfig = config;
    }

    /**
     * Initiates the OIDC authentication flow by redirecting to the authorization endpoint.
     *
     * @param {I_OidcConfig} config - OIDC provider configuration.
     * @returns {Promise<void>}
     */
    async loginWithOidc(config: I_OidcConfig): Promise<void> {
        this.oidcConfig = config;
        const response = await fetch(`${config.issuer}/.well-known/openid-configuration`);
        const discovery = await response.json();

        this.codeVerifier = this.generateCodeVerifier();
        this.oidcState = this.generateState();
        const codeChallenge = await this.generateCodeChallenge(this.codeVerifier!);

        if (typeof window !== 'undefined' && window.sessionStorage) {
            sessionStorage.setItem('docpouch_oidc_state', this.oidcState!);
            sessionStorage.setItem('docpouch_oidc_code_verifier', this.codeVerifier!);
            sessionStorage.setItem('docpouch_oidc_issuer', config.issuer);
            sessionStorage.setItem('docpouch_oidc_client_id', config.clientId);
            sessionStorage.setItem('docpouch_oidc_redirect_uri', config.redirectUri);
        }

        const scope = config.scope || config.scopes?.join(' ') || 'openid profile';
        const params = new URLSearchParams({
            response_type: 'code',
            client_id: config.clientId,
            redirect_uri: config.redirectUri,
            scope,
            state: this.oidcState!,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256'
        });

        window.location.href = `${discovery.authorization_endpoint}?${params.toString()}`;
    }

    /**
     * Handles the OIDC callback by exchanging the authorization code for tokens.
     *
     * @returns {Promise<boolean>} True if the callback was handled successfully.
     */
    async handleOidcCallback(): Promise<boolean> {
        const params = new URLSearchParams(window.location.search);
        const code = params.get('code');
        const state = params.get('state');
        const error = params.get('error');

        if (error) throw new Error(`OAuth error: ${error}`);
        if (!code || !state) return false;

        if (typeof window !== 'undefined' && window.sessionStorage) {
            this.oidcState = sessionStorage.getItem('docpouch_oidc_state') || this.oidcState;
            this.codeVerifier = sessionStorage.getItem('docpouch_oidc_code_verifier') || this.codeVerifier;
            sessionStorage.removeItem('docpouch_oidc_state');
            sessionStorage.removeItem('docpouch_oidc_code_verifier');

            if (!this.oidcConfig) {
                const issuer = sessionStorage.getItem('docpouch_oidc_issuer');
                const clientId = sessionStorage.getItem('docpouch_oidc_client_id');
                const redirectUri = sessionStorage.getItem('docpouch_oidc_redirect_uri');
                if (issuer && clientId && redirectUri) {
                    this.oidcConfig = {issuer, clientId, redirectUri};
                    sessionStorage.removeItem('docpouch_oidc_issuer');
                    sessionStorage.removeItem('docpouch_oidc_client_id');
                    sessionStorage.removeItem('docpouch_oidc_redirect_uri');
                }
            }
        }

        if (state !== this.oidcState) throw new Error('State mismatch');

        const discovery = await this.discoverOidc();
        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: this.oidcConfig!.redirectUri,
            client_id: this.oidcConfig!.clientId,
            code_verifier: this.codeVerifier || ''
        });

        const response = await fetch(discovery.token_endpoint, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: body.toString()
        });

        if (!response.ok) throw new Error('Token exchange failed');
        const raw = await response.json();
        const tokens: I_OidcTokenResponse = {
            accessToken: raw.access_token,
            refreshToken: raw.refresh_token,
            idToken: raw.id_token,
            expiresIn: raw.expires_in,
            tokenType: raw.token_type,
            scope: raw.scope
        };
        this.setOidcTokens(tokens);

        if (this.realTimeSync) this.initWebSocket();

        return true;
    }

    /**
     * Controls where the OIDC session (including the refresh token) is
     * persisted.
     *
     * Switching modes while an OIDC session is active migrates the session
     * copy to the new storage and clears the old one; with no active session
     * only the mode is switched. A stale copy left in a previously used
     * storage is ignored (and purged) by the next restore/persist operation.
     *
     * @param {I_SessionPersistence} mode - Where to persist the OIDC session:
     *   `'memory'` (not persisted; strongest XSS protection, a page reload
     *   requires a full re-login), `'session'` (tab-scoped sessionStorage,
     *   cleared when the browser closes) or `'local'` (localStorage, default,
     *   survives restarts but is the most XSS-exposed option).
     */
    setSessionPersistence(mode: I_SessionPersistence): void {
        if (mode !== 'memory' && mode !== 'session' && mode !== 'local') {
            throw new Error(`Invalid session persistence mode: ${String(mode)}`);
        }
        if (mode === this.sessionPersistence) return;

        const oldMode = this.sessionPersistence;
        const hadSession = this.oidcAccessToken !== null;
        this.sessionPersistence = mode;

        if (hadSession) {
            this.persistOidcSession();
            this.removeOidcSessionFrom(oldMode);
        }
    }

    /**
     * Returns the currently configured session persistence mode.
     *
     * @returns {I_SessionPersistence} The active mode ('memory', 'session' or 'local').
     */
    getSessionPersistence(): I_SessionPersistence {
        return this.sessionPersistence;
    }

    restoreOidcSession(): boolean {
        const stored = this.readPersistedOidcSession();
        if (!stored) {
            // Nothing in the selected storage: purge stale copies that may
            // have been left behind in other storages (mode switches or
            // previous runs) before evaluating logout semantics.
            this.clearPersistedOidcSession();
            // If no session, check if user was just logged out
            if (this.wasJustLoggedOut()) {
                // User was logged out, emit oidc-logout event
                this.emit('oidc-logout');
            }
            return false;
        }
        try {
            const session = JSON.parse(stored);
            if (!session.accessToken || Date.now() >= session.expiry) {
                this.clearPersistedOidcSession();
                return false;
            }
            this.authMethod = 'oidc';
            this.oidcAccessToken = session.accessToken;
            this.oidcRefreshToken = session.refreshToken || null;
            this.oidcIdToken = session.idToken || null;
            this.oidcTokenExpiry = session.expiry;
            return true;
        } catch {
            this.clearPersistedOidcSession();
            return false;
        }
    }

    /**
     * Ensures the OIDC access token is valid, refreshing it if necessary.
     */
    async ensureValidOidcToken(): Promise<string> {
        if (this.authMethod !== 'oidc' || !this.oidcAccessToken)
            throw new Error('Not authenticated via OIDC');

        if (Date.now() >= this.oidcTokenExpiry - 60000) {
            await this.refreshOidcToken();
        }
        return this.oidcAccessToken!;
    }

    /**
     * Returns the current authentication method.
     *
     * @returns {'jwt' | 'oidc' | 'apiKey' | 'none'} The active auth method.
     */
    getAuthMethod(): 'jwt' | 'oidc' | 'apiKey' | 'none' {
        return this.authMethod;
    }

    /**
     * Checks whether the client is currently authenticated.
     *
     * @returns {boolean} True if authenticated.
     */
    isAuthenticated(): boolean {
        if (this.authMethod === 'none') {
            return false;
        }
        if (this.authMethod === 'oidc') {
            return this.oidcAccessToken !== null && Date.now() < this.oidcTokenExpiry;
        }
        // Both JWT tokens and API keys live in authToken.
        return !!this.authToken;
    }

    /**
     * Returns the current active token, regardless of auth method.
     *
     * @returns {string | null} The active token or null.
     */
    getToken(): string | null {
        return this.authMethod === 'oidc' ? this.oidcAccessToken : this.authToken;
    }

    /**
     * Logs out the client, clearing all tokens and disconnecting WebSocket.
     *
     * @param {LogoutOptions} [options] - Logout options for OIDC logout
     * @returns {Promise<void>}
     */
    async logout(options?: LogoutOptions): Promise<void> {
        const wasOidc = this.authMethod === 'oidc';

        // For OIDC, redirect to /end_session endpoint
        if (wasOidc && this.oidcConfig && typeof window !== 'undefined') {
            // Use postLogoutRedirectUri if available, otherwise fallback to redirectUri
            const redirectUri = options?.redirectUri || this.oidcConfig.postLogoutRedirectUri || this.oidcConfig.redirectUri || window.location.origin;
            let url = `${this.oidcConfig.issuer}/end_session?post_logout_redirect_uri=${encodeURIComponent(redirectUri)}`;

            // Add id_token_hint if available
            const idToken = options?.idTokenHint || this.oidcIdToken;
            if (idToken) {
                url += `&id_token_hint=${idToken}`;
            }

            // DO NOT clear tokens before redirect - wait for redirect back to determine actual logout status
            // Instead, set a flag to indicate we're in logout process
            if (typeof window !== 'undefined' && window.sessionStorage) {
                sessionStorage.setItem('docpouch_logout_in_progress', 'true');
            }

            // Redirect to OIDC logout endpoint
            window.location.href = url;
            return;
        }

        // For JWT, API key or no auth, just clear local state
        const wasJwt = this.authMethod === 'jwt';
        this.authToken = null;
        this.clearOidcTokens();
        this.authMethod = 'none';
        if (typeof window !== 'undefined' && window.localStorage) {
            localStorage.removeItem('apiKey');
        }
        if (this.socket.connected) this.socket.disconnect();
        if (typeof window !== 'undefined' && window.location &&
            (window.location.search.includes('code=') || window.location.search.includes('state='))) {
            window.history.replaceState({}, '', window.location.pathname);
        }

        // Emit appropriate logout events
        if (wasJwt) {
            this.emit('jwt-logout');
            this.emit('logout');
        } else if (!wasOidc) {
            // No auth case
            this.emit('logout');
        }
    }

    /**
     * Explicitly logout from OIDC provider
     * Redirects to /end_session endpoint
     *
     * @param {LogoutOptions} [options] - Logout options
     * @returns {Promise<void>}
     */
    async logoutOidc(options?: LogoutOptions): Promise<void> {
        if (this.authMethod !== 'oidc') {
            throw new Error('Not logged in with OIDC');
        }

        if (!this.oidcConfig?.issuer) {
            throw new Error('OIDC issuer not configured');
        }

        const {
            redirectUri = this.oidcConfig.postLogoutRedirectUri || this.oidcConfig.redirectUri || window.location.origin,
            idTokenHint
        } = options || {};

        let url = `${this.oidcConfig.issuer}/end_session?post_logout_redirect_uri=${encodeURIComponent(redirectUri)}`;

        if (idTokenHint) {
            url += `&id_token_hint=${idTokenHint}`;
        } else if (this.oidcIdToken) {
            url += `&id_token_hint=${this.oidcIdToken}`;
        }

        // DO NOT clear tokens before redirect - wait for redirect back to determine actual logout status
        // Instead, set a flag to indicate we're in logout process
        if (typeof window !== 'undefined' && window.sessionStorage) {
            sessionStorage.setItem('docpouch_logout_in_progress', 'true');
        }

        // Emit OIDC logout event
        this.emit('oidc-logout');
        this.emit('logout');

        window.location.href = url;
    }

    /**
     * Logout from JWT (client-side only)
     *
     * @returns {Promise<void>}
     */
    async logoutJwt(): Promise<void> {
        if (this.authMethod !== 'jwt') {
            throw new Error('Not logged in with JWT');
        }

        this.authToken = null;
        this.authMethod = 'none';
        if (this.socket.connected) this.socket.disconnect();
        if (typeof window !== 'undefined' && window.location &&
            (window.location.search.includes('code=') || window.location.search.includes('state='))) {
            window.history.replaceState({}, '', window.location.pathname);
        }

        // Emit JWT logout event
        if (this.events['jwt-logout']) {
            this.events['jwt-logout']!();
        }
        if (this.events['logout']) {
            this.events['logout']!();
        }
    }

    /**
     * Listen for logout events
     */
    onLogout(callback: () => void): void {
        this.events['logout'] = callback;
    }

    /**
     * Listen for OIDC logout specifically
     */
    onOidcLogout(callback: () => void): void {
        this.events['oidc-logout'] = callback;
    }

    /**
     * Listen for JWT logout specifically
     */
    onJwtLogout(callback: () => void): void {
        this.events['jwt-logout'] = callback;
    }

    /**
     * Check if user was just logged out (after redirect from /end_session)
     * Checks URL for logout indicator or checks localStorage
     *
     * @returns {boolean} True if user was just logged out
     */
    wasJustLoggedOut(): boolean {
        // Check if we're in the middle of a logout process
        const logoutInProgress = typeof window !== 'undefined' && window.sessionStorage
            ? sessionStorage.getItem('docpouch_logout_in_progress') === 'true'
            : false;

        if (!logoutInProgress) {
            return false;
        }

        // Check URL query parameters for logout confirmation
        // Also check hash parameters for hash-mode routing compatibility
        const searchParams = new URLSearchParams(window.location.search);
        const hashQuery = window.location.hash.includes('?')
            ? window.location.hash.split('?')[1]
            : window.location.hash.replace(/^#\/?/, '');
        const hashParams = new URLSearchParams(hashQuery);
        const logoutParam = searchParams.get('logout') || hashParams.get('logout');

        // If logout parameter is explicitly 'no', user cancelled
        if (logoutParam === 'no') {
            // Clear the logout in progress flag
            if (typeof window !== 'undefined' && window.sessionStorage) {
                sessionStorage.removeItem('docpouch_logout_in_progress');
            }
            return false;
        }

        // If logout parameter is 'yes' or 'true', user confirmed logout
        if (logoutParam === 'yes' || logoutParam === 'true') {
            // Clear the logout in progress flag
            if (typeof window !== 'undefined' && window.sessionStorage) {
                sessionStorage.removeItem('docpouch_logout_in_progress');
            }
            // Clear tokens as user confirmed logout
            this.authToken = null;
            this.clearOidcTokens();
            this.authMethod = 'none';
            if (this.socket.connected) this.socket.disconnect();
            return true;
        }

        // If no logout parameter but we were in logout process, 
        // check if OIDC provider sent us back without confirmation
        // This could happen if there was an error or user cancelled in another way
        if (logoutParam === null) {
            // Check if this is a post-logout redirect - assume logout was successful
            // unless there's an error parameter
            const errorParam = searchParams.get('error') || hashParams.get('error');
            if (!errorParam) {
                // Clear the logout in progress flag
                if (typeof window !== 'undefined' && window.sessionStorage) {
                    sessionStorage.removeItem('docpouch_logout_in_progress');
                }
                // Clear tokens
                this.authToken = null;
                this.clearOidcTokens();
                this.authMethod = 'none';
                if (this.socket.connected) this.socket.disconnect();
                return true;
            } else {
                // There was an error, assume logout was cancelled
                // Clear the logout in progress flag
                if (typeof window !== 'undefined' && window.sessionStorage) {
                    sessionStorage.removeItem('docpouch_logout_in_progress');
                }
                return false;
            }
        }

        // Default case - clear the flag to prevent stuck state
        if (typeof window !== 'undefined' && window.sessionStorage) {
            sessionStorage.removeItem('docpouch_logout_in_progress');
        }
        return false;
    }

    // OIDC Dynamic Client Registration Methods

    /**
     * Registers a new OIDC client with the server (dynamic client registration).
     *
     * @param {I_OidcClientRegistration} registration - Client metadata for registration.
     * @param {string} [registrationToken] - Initial registration access token. If not provided, the current auth token is used.
     * @returns {Promise<I_OidcClientResponse>} The registered client details.
     */
    async registerOidcClient(registration: I_OidcClientRegistration, registrationToken?: string): Promise<I_OidcClientResponse> {
        return await this.request<I_OidcClientResponse>('/oidc/reg', 'POST', registration, true, registrationToken);
    }

    /**
     * Retrieves the registration state of an existing OIDC client.
     *
     * @param {string} clientId - The client identifier.
     * @param {string} [registrationToken] - The registration access token. If not provided, the current auth token is used.
     * @returns {Promise<I_OidcClientResponse>} The client details.
     */
    async getOidcClient(clientId: string, registrationToken?: string): Promise<I_OidcClientResponse> {
        return await this.request<I_OidcClientResponse>(`/oidc/reg/${clientId}`, 'GET', undefined, true, registrationToken);
    }

    /**
     * Updates the registration of an existing OIDC client.
     *
     * @param {string} clientId - The client identifier.
     * @param {I_OidcClientRegistration} registration - Updated client metadata.
     * @param {string} [registrationToken] - The registration access token. If not provided, the current auth token is used.
     * @returns {Promise<I_OidcClientResponse>} The updated client details.
     */
    async updateOidcClient(clientId: string, registration: I_OidcClientRegistration, registrationToken?: string): Promise<I_OidcClientResponse> {
        return await this.request<I_OidcClientResponse>(`/oidc/reg/${clientId}`, 'PUT', registration, true, registrationToken);
    }

    /**
     * Deletes an OIDC client registration.
     *
     * @param {string} clientId - The client identifier.
     * @param {string} [registrationToken] - The registration access token. If not provided, the current auth token is used.
     * @returns {Promise<void>}
     */
    async deleteOidcClient(clientId: string, registrationToken?: string): Promise<void> {
        await this.request<void>(`/oidc/reg/${clientId}`, 'DELETE', undefined, true, registrationToken);
    }

    /**
     * Sets up permanent socket listeners for the client.
     *
     * @private
     */
    private setupPermanentSocketListeners() {
        // These are permanent listeners that won't be removed
        this.socket.on('connect_error', (error) => {
            console.error('Socket connection error:', error.message);
            this.connectionInProgress = false;
        });

        this.socket.on('connect', () => {
            console.log('Socket connected successfully with ID:', this.socket.id);
            this.connectionInProgress = false;
        });

        this.socket.on('disconnect', (reason) => {
            console.log('Socket disconnected. Reason:', reason);
            this.connectionInProgress = false;
        });

        this.socket.on('error', (error) => {
            console.error('Socket error:', error);
            this.connectionInProgress = false;
        });
    }

    /**
     * Initializes the WebSocket connection with the server.
     *
     * @private
     */
    private initWebSocket() {
        const token = this.authMethod === 'oidc' ? this.oidcAccessToken : this.authToken;
        console.log("initWebSocket called. Auth token present:", !!this.authToken,
            "Connection in progress:", this.connectionInProgress,
            "Socket connected:", this.socket.connected,
            "Auth method:", this.authMethod);

        if (!token) {
            console.log("Skipping WebSocket initialization: No auth token");
            return;
        }

        if (this.connectionInProgress) {
            console.log("Connection already in progress, skipping initialization");
            return;
        }

        if (this.socket.connected) {
            console.log("Socket already connected with ID:", this.socket.id);
            return;
        }

        this.connectionInProgress = true;

        try {
            console.log("Setting up WebSocket connection with token");

            // Update the auth token
            this.socket.auth = {token};

            // Remove any dynamic event listeners that might have been added
            this.socket.offAny();

            // Set up event handler for application events
            this.socket.onAny((event: I_EventString, data: I_WsMessage) => {
                if (event === "heartbeatPing") {
                    console.log("Ping event received:", data);
                    this.socket.emit("heartbeatPong", Date.now());
                } else if (this.callbackFunction) {
                    this.callbackFunction(event, data);
                }
            });

            // Connect to the server
            console.log("Connecting socket with auth token");
            this.socket.connect();

            // Add a timeout to detect if connection is taking too long
            setTimeout(() => {
                if (this.connectionInProgress) {
                    console.warn("Socket connection attempt timed out after 5 seconds");
                    this.connectionInProgress = false;

                    // If we're still not connected after the timeout, try again with polling
                    if (!this.socket.connected) {
                        console.log("Retrying connection with polling transport");
                        this.socket.io.opts.transports = ['polling', 'websocket'];
                        this.socket.connect();
                    }
                }
            }, 5000);
        } catch (error) {
            console.error('Error in initWebSocket:', error);
            this.connectionInProgress = false;
        }
    }

    /**
     * Sends an HTTP request to the configured docPouch backend.
     *
     * @template T
     * @param {string} endpoint - Relative API endpoint (with or without leading slash).
     * @param {string} method - HTTP method.
     * @param {any} [body] - Optional JSON body.
     * @param {boolean} [requiresAuth=true] - Whether the Authorization header should be attached.
     * @returns {Promise<T>} Parsed JSON response body.
     * @private
     */
    private async request<T>(endpoint: string, method: string, body?: any, requiresAuth: boolean = true, authTokenOverride?: string): Promise<T> {
        const headers: HeadersInit = {
            'Content-Type': 'application/json',
        };

        const authToken = authTokenOverride ?? (this.authMethod === 'oidc'
            ? await this.ensureValidOidcToken().catch(() => null)
            : this.authToken);

        if (requiresAuth && authToken)
            headers['Authorization'] = `Bearer ${authToken}`;
        if (this.socket.id)
            headers['X-Socket-ID'] = this.socket.id;

        const options: RequestInit = {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined
        };

        const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        const trimmedBaseUrl = this.baseUrl.endsWith('/') ? this.baseUrl.slice(0, -1) : this.baseUrl;
        // If the caller's `host` already includes a port (e.g.
        // `http://localhost:3030`) we must not append `this.port` or
        // the URL would end up like `http://localhost:3030:3030` or
        // `http://localhost:3030:80`. Only fall back to the constructor
        // `port` argument when the URL has no port of its own.
        const hasExplicitPort = /:\d+(?=\/|$)/.test(trimmedBaseUrl);
        const normalizedBaseUrl = !hasExplicitPort && this.port
            ? `${trimmedBaseUrl}:${this.port}`
            : trimmedBaseUrl;
        const url = `${normalizedBaseUrl}${normalizedEndpoint}`;
        const response = await fetch(url, options);

        if (!response.ok) {
            // Only 401 means the token itself is invalid. A 403 ("role
            // insufficient") does not invalidate the token, so it is kept.
            if (response.status === 401) {
                this.authToken = null;
            }
            // The numeric status is attached to the error so callers can
            // branch on documented status codes (e.g. the 404 NO_PASSKEYS
            // answer of POST /auth/passkey/authn/options) without parsing
            // the message. The message itself stays unchanged.
            const error: Error & { status?: number } = new Error(`API error: ${response.status} ${response.statusText}`);
            error.status = response.status;
            throw error;
        }

        if (response.status === 204) return undefined as T;

        return await response.json() as T;
    }

    // OIDC Private Helpers

    private async discoverOidc(): Promise<any> {
        const response = await fetch(`${this.oidcConfig!.issuer}/.well-known/openid-configuration`);
        return response.json();
    }

    private setOidcTokens(tokens: I_OidcTokenResponse): void {
        this.authMethod = 'oidc';
        this.oidcAccessToken = tokens.accessToken;
        this.oidcRefreshToken = tokens.refreshToken || this.oidcRefreshToken;
        this.oidcIdToken = tokens.idToken || null;
        this.oidcTokenExpiry = Date.now() + (tokens.expiresIn * 1000);
        this.persistOidcSession();
    }

    private clearOidcTokens(): void {
        this.oidcAccessToken = null;
        this.oidcRefreshToken = null;
        this.oidcIdToken = null;
        this.oidcTokenExpiry = 0;
        this.codeVerifier = null;
        this.oidcState = null;
        if (this.authMethod === 'oidc') this.authMethod = 'none';
        this.clearPersistedOidcSession();
    }

    /**
     * Resolves the Web Storage instance that backs a session persistence
     * mode. Returns null for 'memory' (no storage) and in every non-browser
     * environment where the requested storage is unavailable.
     */
    private storageFor(mode: I_SessionPersistence): Storage | null {
        if (mode === 'memory' || typeof window === 'undefined') return null;
        return mode === 'session' ? window.sessionStorage : window.localStorage;
    }

    /**
     * Removes only the OIDC session copy that belongs to the given mode,
     * leaving copies in other storages untouched (used during mode
     * migrations).
     */
    private removeOidcSessionFrom(mode: I_SessionPersistence): void {
        if (mode === 'memory') {
            this.memoryOidcSession = null;
            return;
        }
        const storage = this.storageFor(mode);
        if (storage) storage.removeItem('docpouch_oidc_session');
    }

    /**
     * Reads the serialized OIDC session copy from the storage selected by
     * the current `sessionPersistence` mode.
     */
    private readPersistedOidcSession(): string | null {
        if (this.sessionPersistence === 'memory') return this.memoryOidcSession;
        const storage = this.storageFor(this.sessionPersistence);
        return storage ? storage.getItem('docpouch_oidc_session') : null;
    }

    private persistOidcSession(): void {
        const session = {
            accessToken: this.oidcAccessToken,
            refreshToken: this.oidcRefreshToken,
            idToken: this.oidcIdToken,
            expiry: this.oidcTokenExpiry
        };
        const serialized = JSON.stringify(session);
        if (this.sessionPersistence === 'memory') {
            this.memoryOidcSession = serialized;
            return;
        }
        const storage = this.storageFor(this.sessionPersistence);
        if (storage) storage.setItem('docpouch_oidc_session', serialized);
    }

    private clearPersistedOidcSession(): void {
        this.memoryOidcSession = null;
        if (typeof window !== 'undefined') {
            // Remove from both storages so stale copies can never survive
            // a mode switch or a logout.
            if (window.localStorage) window.localStorage.removeItem('docpouch_oidc_session');
            if (window.sessionStorage) window.sessionStorage.removeItem('docpouch_oidc_session');
        }
    }

    private async refreshOidcToken(): Promise<void> {
        if (!this.oidcRefreshToken) throw new Error('No refresh token available');
        const discovery = await this.discoverOidc();
        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: this.oidcRefreshToken,
            client_id: this.oidcConfig!.clientId
        });

        const response = await fetch(discovery.token_endpoint, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: body.toString()
        });

        if (!response.ok) {
            this.clearOidcTokens();
            throw new Error('Token refresh failed');
        }
        const raw = await response.json();
        const tokens: I_OidcTokenResponse = {
            accessToken: raw.access_token,
            refreshToken: raw.refresh_token,
            idToken: raw.id_token,
            expiresIn: raw.expires_in,
            tokenType: raw.token_type,
            scope: raw.scope
        };
        this.setOidcTokens(tokens);
    }

    private generateCodeVerifier(): string {
        const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
        const array = new Uint8Array(64);
        crypto.getRandomValues(array);
        return Array.from(array, byte => charset[byte % charset.length]).join('');
    }

    private async generateCodeChallenge(verifier: string): Promise<string> {
        const encoder = new TextEncoder();
        const data = encoder.encode(verifier);
        const digest = await crypto.subtle.digest('SHA-256', data);
        return btoa(String.fromCharCode(...new Uint8Array(digest)))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
    }

    private generateState(): string {
        const array = new Uint8Array(32);
        crypto.getRandomValues(array);
        return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
    }

    /**
     * Get post_logout_redirect_uri after OIDC logout
     *
     * @returns {string | null} The post logout redirect URI or null if not set
     */
    getPostLogoutRedirectUri(): string | null {
        return localStorage.getItem('postLogoutRedirectUri');
    }

    /**
     * Emit an event
     */
    private emit(event: string): void {
        if (this.events[event]) {
            this.events[event]!();
        }
    }

    // Convenience OIDC methods

    /**
     * Fetches the OIDC client configuration from the server's
     * `/api/oidc-client-config` endpoint. This is the first step in any
     * OIDC flow: call this method to discover whether OIDC is configured
     * and, if so, obtain the issuer, clientId, redirectUri, etc.
     *
     * The returned object matches the {@link I_OidcClientConfig} shape which
     * can be passed directly to {@link setOidcConfig} or
     * {@link loginWithOidc}.
     *
     * @returns {Promise<I_OidcClientConfig | null>} The client config if
     *   OIDC is configured, or null if the server reports OIDC is not
     *   available.
     */
    async fetchOidcClientConfig(): Promise<I_OidcClientConfig | null> {
        try {
            const data = await this.request<I_OidcClientConfig>('/api/oidc-client-config', 'GET', undefined, false);
            if (!data) return null;
            // The server may or may not include `configured`. If it has an
            // `issuer` field we consider it valid regardless.
            if (data.configured === false) return null;
            if (!data.issuer) return null;
            return data;
        } catch {
            return null;
        }
    }

    /**
     * Fetches the currently authenticated user's profile from the
     * `/users/whoami` endpoint. Works with both JWT and OIDC
     * authentication — the correct token is sent automatically.
     *
     * @returns {Promise<I_UserEntry | null>} The user profile (the
     *   response includes the effective `role`), or null if the request
     *   fails or the user is not authenticated.
     */
    async getCurrentUser(): Promise<I_UserEntry | null> {
        try {
            return await this.request<I_UserEntry>('/users/whoami', 'GET');
        } catch {
            return null;
        }
    }

    /**
     * Ensures an OIDC client is registered with the DocPouch server
     * (dynamic client registration). If a `clientId` is found in
     * localStorage under `docpouch_oidc_client_id`, it attempts to
     * update the existing registration. If that fails (or no stored ID
     * exists), a new client is registered via
     * {@link registerOidcClient}.
     *
     * This method manages the `docpouch_oidc_client_id` localStorage
     * key automatically. Call it before {@link loginWithOidc} when
     * acting as a third-party relying party (i.e. not the built-in
     * admin UI).
     *
     * @param {string} redirectUri - The URI the IdP should redirect to
     *   after login.
     * @param {string} [registrationToken] - Initial access token for
     *   the `/oidc/reg` endpoint. If omitted the current auth token is
     *   used.
     * @param {object} [options] - Additional options.
     * @param {string} [options.clientName] - Display name for the
     *   client registration (default `'DocPouch Client'`).
     * @param {string} [options.postLogoutRedirectUri] - If provided,
     *   also registers this URI as a post-logout redirect.
     * @returns {Promise<string>} The resolved clientId.
     */
    async ensureOidcClient(redirectUri: string, registrationToken?: string, options?: {
        clientName?: string;
        postLogoutRedirectUri?: string;
    }): Promise<string> {
        const clientName = options?.clientName || 'DocPouch Client';
        const postLogoutRedirectUri = options?.postLogoutRedirectUri;

        const storedClientId = typeof window !== 'undefined' && window.localStorage
            ? localStorage.getItem('docpouch_oidc_client_id')
            : null;

        const postLogoutUris = postLogoutRedirectUri
            ? [redirectUri, postLogoutRedirectUri]
            : [redirectUri];

        const payload: I_OidcClientRegistration = {
            client_name: clientName,
            redirect_uris: [redirectUri],
            post_logout_redirect_uris: postLogoutUris,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            application_type: 'web',
        };

        if (storedClientId) {
            try {
                await this.updateOidcClient(storedClientId, payload, registrationToken);
                return storedClientId;
            } catch {
                // Update failed, will re-register below
            }
        }

        const response = await this.registerOidcClient(payload, registrationToken);
        if (typeof window !== 'undefined' && window.localStorage) {
            localStorage.setItem('docpouch_oidc_client_id', response.client_id);
        }
        if (response.registration_access_token && typeof window !== 'undefined' && window.localStorage) {
            localStorage.setItem('docpouch_registration_token', response.registration_access_token);
        }
        return response.client_id;
    }

    /**
     * Attempts to restore an existing authentication session (API key,
     * JWT or OIDC) from browser storage. This is the recommended entry
     * point on page load:
     *
     * 1. If an OIDC logout redirect was just completed, clears local
     *    state and returns `{method: 'none'}`.
     * 2. If the URL contains `code` and `state` params, exchanges them
     *    for OIDC tokens via {@link handleOidcCallback}.
     * 3. If a persisted OIDC session exists, restores it.
     * 4. Restores a persisted API key set via {@link setApiKey}.
     * 5. Falls back to a JWT token in localStorage.
     *
     * @returns {Promise<I_AuthState>} The authentication state after
     *   attempting restoration.
     */
    async initAuth(): Promise<I_AuthState> {
        // 1. Check for logout redirect
        if (this.wasJustLoggedOut()) {
            this.authToken = null;
            this.clearOidcTokens();
            this.authMethod = 'none';
            this.clearPersistedAuthState();
            return {method: 'none', token: null, isAdmin: false, userName: ''};
        }

        // 2. Try OIDC callback (code/state in URL)
        try {
            const handled = await this.handleOidcCallback();
            if (handled) {
                const token = this.getToken();
                if (token) {
                    this.persistAuthMethod('oidc');
                    return {method: 'oidc', token, isAdmin: false, userName: ''};
                }
            }
        } catch (e) {
            console.error('OIDC callback error:', e);
            // Clean up URL: remove leftover code/state params so they
            // don't trigger another failed attempt on reload.
            if (typeof window !== 'undefined' && window.location &&
                (window.location.search.includes('code=') || window.location.search.includes('state='))) {
                window.history.replaceState({}, '', window.location.pathname);
            }
            // A failed OIDC callback means the flow is invalid; clear any
            // stale OIDC session so restoreOidcSession() won't restore it.
            this.clearOidcTokens();
        }

        // 3. Try OIDC session restore
        if (this.restoreOidcSession()) {
            const token = this.getToken();
            if (token) {
                this.persistAuthMethod('oidc');
                return {method: 'oidc', token, isAdmin: false, userName: ''};
            }
        }

        // 4. Restore a persisted API key
        if (typeof window !== 'undefined' && window.localStorage) {
            const storedApiKey = localStorage.getItem('apiKey');
            if (storedApiKey) {
                this.authToken = storedApiKey;
                this.authMethod = 'apiKey';
                this.persistAuthMethod('apiKey');
                return {method: 'apiKey', token: storedApiKey, isAdmin: false, userName: ''};
            }
        }

        // 5. Fallback to JWT token
        if (typeof window !== 'undefined' && window.localStorage) {
            const storedToken = localStorage.getItem('authToken');
            if (storedToken) {
                this.authToken = storedToken;
                this.authMethod = 'jwt';
                return {method: 'jwt', token: storedToken, isAdmin: false, userName: ''};
            }
        }

        return {method: 'none', token: null, isAdmin: false, userName: ''};
    }

    /**
     * Clears all local authentication state — JWT token, OIDC tokens,
     * persisted sessions, and localStorage keys managed by this library.
     * Disconnects the WebSocket if connected.
     *
     * This does NOT redirect to an OIDC end-session endpoint. For a
     * full RP-initiated logout use {@link logout} or
     * {@link logoutOidc}.
     */
    clearAuth(): void {
        this.authToken = null;
        this.clearOidcTokens();
        this.authMethod = 'none';
        if (this.socket.connected) {
            this.socket.disconnect();
        }
        this.clearPersistedAuthState();
    }

    /**
     * Persists the current authentication method to localStorage so it
     * can be restored after a page reload.
     *
     * @param {'jwt' | 'oidc' | 'apiKey'} method - The auth method to persist.
     */
    persistAuthMethod(method: 'jwt' | 'oidc' | 'apiKey'): void {
        if (typeof window !== 'undefined' && window.localStorage) {
            localStorage.setItem('authMethod', method);
        }
    }

    /**
     * Removes all localStorage keys managed by docpouch-client:
     * `authToken`, `authMethod`, `docpouch_oidc_session`,
     * `docpouch_oidc_client_id`, `docpouch_registration_token`,
     * `isAdmin`, and `postLogoutRedirectUri`. The OIDC session key is
     * removed from both localStorage and sessionStorage so no stale
     * copy survives a logout or an auth-state reset.
     */
    clearPersistedAuthState(): void {
        if (typeof window !== 'undefined' && window.localStorage) {
            localStorage.removeItem('authToken');
            localStorage.removeItem('authMethod');
            localStorage.removeItem('apiKey');
            localStorage.removeItem('docpouch_oidc_session');
            localStorage.removeItem('docpouch_oidc_client_id');
            localStorage.removeItem('docpouch_registration_token');
            localStorage.removeItem('isAdmin');
            localStorage.removeItem('postLogoutRedirectUri');
        }
        if (typeof window !== 'undefined' && window.sessionStorage) {
            sessionStorage.removeItem('docpouch_oidc_session');
        }
    }

    /**
     * Convenience method to fetch the OIDC client config from the server
     * and immediately initiate the OIDC login redirect. This combines
     * {@link fetchOidcClientConfig} and {@link loginWithOidc} into a
     * single call.
     *
     * @param {string} [registrationToken] - Optional initial access
     *   token for dynamic client registration. If provided and no
     *   client config is available from the server, the method attempts
     *   dynamic registration via {@link ensureOidcClient}.
     * @returns {Promise<void>}
     */
    async startOidcLogin(registrationToken?: string): Promise<void> {
        let config = this.oidcConfig;
        if (!config) {
            config = await this.fetchOidcClientConfig();
        }
        if (!config && registrationToken) {
            const redirectUri = typeof window !== 'undefined'
                ? window.location.origin + window.location.pathname
                : '';
            const clientId = await this.ensureOidcClient(redirectUri, registrationToken, {
                postLogoutRedirectUri: redirectUri,
            });
            const issuer = this.getOidcIssuer();
            config = {
                issuer,
                clientId,
                redirectUri,
                postLogoutRedirectUri: redirectUri,
                scope: 'openid profile email offline_access',
            };
        }
        if (!config) {
            throw new Error('OIDC is not configured on this server');
        }
        this.setOidcConfig(config);
        await this.loginWithOidc(config);
    }

    /**
     * Derives the OIDC issuer URL from the client's baseUrl. By
     * convention the DocPouch OIDC provider is mounted at
     * `${baseUrl}/oidc`.
     *
     * @returns {string} The issuer URL.
     */
    getOidcIssuer(): string {
        const trimmedBaseUrl = this.baseUrl.endsWith('/') ? this.baseUrl.slice(0, -1) : this.baseUrl;
        const hasExplicitPort = /:\d+(?=\/|$)/.test(trimmedBaseUrl);
        const normalizedBaseUrl = !hasExplicitPort && this.port
            ? `${trimmedBaseUrl}:${this.port}`
            : trimmedBaseUrl;
        return `${normalizedBaseUrl}/oidc`;
    }
}

// Common type definitions for both frontend and backend

// Role model
export type I_Role = 'member' | 'manager' | 'admin' | 'superadmin';
export type I_AssignableRole = 'member' | 'manager' | 'admin';    // stored on users; superadmin is expressed by isAdmin
export type I_ProtectionRole = 'manager' | 'admin' | 'superadmin'; // minRole for protected structures

// User related types
export interface I_UserEntry extends I_UserCreation {
    _id: string;
    role?: I_AssignableRole; // effective role = isAdmin ? 'superadmin' : (role ?? 'member')
    /** Number of passkeys enrolled by this user. Only populated by `GET /users/whoami`. */
    passkeyCount?: number;
}

export interface I_UserLogin {
    name: string;
    password: string;
}

export interface I_UserCreation {
    name: string;
    password: string;
    email?: string;
    department: string;
    group: string;
    /** super-admin privileges */
    isAdmin: boolean;
    role?: I_AssignableRole; // server defaults to 'member'
}

export interface I_UserUpdate {
    _id?: string;
    name?: string;
    password?: string;
    email?: string;
    department?: string;
    group?: string;
    /** super-admin privileges */
    isAdmin?: boolean;
    role?: I_AssignableRole; // super-admin only; server 401s otherwise (own account included)
}

export interface I_UserDisplay {
    _id: string;
    username: string;
    department: string;
    group: string;
    email?: string;
    role?: I_AssignableRole;
}

export interface I_LoginResponse {
    _id: string;
    token?: string;
    isAdmin: boolean;
    userName: string;
    expiresIn?: number;
}

export interface LogoutOptions {
    redirectUri?: string;     // Where to redirect after OIDC logout (default: app root)
    idTokenHint?: string;     // Optional ID token hint for logout confirmation
}

export interface I_OidcConfig {
    issuer: string;
    clientId: string;
    redirectUri: string;
    scope?: string;
    scopes?: string[];
    clientSecret?: string;
    postLogoutRedirectUri?: string;  // NEW: Post logout redirect URI
}

export interface I_OidcClientConfig extends I_OidcConfig {
    configured?: boolean;
    apiBaseUrl?: string;
}

export interface I_OidcTokenResponse {
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
    expiresIn: number;
    tokenType: string;
    scope: string;
}

export interface I_OidcUserInfo {
    sub: string;
    name?: string;
    email?: string;
}

export interface I_OidcClientRegistration {
    client_name: string;
    redirect_uris: string[];
    post_logout_redirect_uris?: string[];  // NEW: Support for post-logout redirect URIs
    grant_types?: string[];
    response_types?: string[];
    scope?: string;
    token_endpoint_auth_method?: 'client_secret_basic' | 'client_secret_post' | 'none';
    application_type?: 'web' | 'native';
    logo_uri?: string;
    client_uri?: string;
    policy_uri?: string;
    tos_uri?: string;
}

export interface I_OidcClientResponse {
    client_id: string;
    client_secret?: string;
    client_secret_expires_at?: number;
    client_id_issued_at?: number;
    registration_access_token?: string;
    registration_client_uri?: string;
    client_name?: string;
    redirect_uris?: string[];
    post_logout_redirect_uris?: string[];  // NEW: Support for post-logout redirect URIs
    grant_types?: string[];
    response_types?: string[];
    scope?: string;
    token_endpoint_auth_method?: string;
}

export interface I_AuthState {
    method: 'jwt' | 'oidc' | 'apiKey' | 'none';
    token: string | null;
    isAdmin: boolean;
    userName: string;
}

export type I_SessionPersistence = 'memory' | 'session' | 'local';

/**
 * Optional options accepted by the docPouchClient constructor (4th
 * parameter).
 */
export interface I_DocPouchClientOptions {
    /**
     * Where the OIDC session (including the refresh token) is persisted.
     *
     * - 'local' (default): localStorage - survives page reloads and browser
     *   restarts; the most XSS-exposed option (kept for backward
     *   compatibility).
     * - 'session': sessionStorage - tab-scoped, cleared when the browser
     *   closes; still XSS-readable but with a shorter lifetime.
     * - 'memory': tokens are kept in memory only - strongest protection,
     *   but a page reload requires a full re-login.
     */
    persistSession?: I_SessionPersistence;
}

// Document related types
export interface I_DocumentEntry extends I_DocumentCreationOwned {
    _id: string;
}

export interface I_DocumentCreation {
    title: string;
    description?: string;
    type: number;
    subType: number;
    content: any;
    shareWithGroup: boolean;
    shareWithDepartment: boolean;
    public: boolean;
    anonymous?: boolean;  // NEW: Optional flag for anonymous documents
}


export interface I_DocumentCreationOwned extends I_DocumentCreation {
    owner: string;
}

export interface I_DocumentUpdate extends I_DocumentQuery {
    content?: any;
    description?: string;
}

export interface I_DocumentQuery {
    _id?: string;
    owner?: string;
    description?: string;
    title?: string;
    type?: number;
    subType?: number;
    shareWithGroup?: boolean;
    shareWithDepartment?: boolean;
    public?: boolean;
}


// Structure related types
export interface I_DataStructure {
    _id?: string | undefined;
    name: string;
    description: string;
    type: number;
    subType: number
    fields: I_StructureField[];
}

export interface I_StructureField {
    name: string;
    displayName: string; //should not contain spaces or non-ASCII characters
    type: string;
    items?: string;
}

export interface I_StructureCreation {
    name: string;
    description?: string;
    type: number;
    subType: number; // required by the server schema
    fields: I_StructureField[];
}

export interface I_StructureUpdate {
    _id?: string
    name?: string;
    description?: string;
    type: number;
    subType: number; // required (not optional — structureUpdateSchema has .required())
    fields?: I_StructureField[];
}

// Structure access control types
export interface I_AnonymousStructureEntry {
    _id?: string;
    type: number;
    subType: number;
}

export interface I_ProtectedStructureEntry {
    _id?: string;
    type: number;
    subType: number;
    /** Lowest role that may create, change or remove documents of this structure. */
    minRole: I_ProtectionRole;
}

// Passkey (WebAuthn) related types
// Loose, structural WebAuthn types without a dependency on @simplewebauthn/*:
// the UI passes the objects returned by @simplewebauthn/browser straight
// through, so a subset of fields is enough for callers to typecheck. The
// two response passthrough types deliberately declare NO index signature:
// an index signature on the target would make the (interface-typed) outputs
// of startRegistration()/startAuthentication() unassignable. The option
// types keep an index signature and mirror the required fields of the
// real PublicKeyCredential*OptionsJSON, so they stay directly usable as
// `optionsJSON` for those methods.

/** Client-safe passkey metadata (no key material). Mirrors the server. */
export interface I_PasskeySummary {
    _id: string;
    name: string;
    /** Epoch milliseconds. */
    createdAt: number;
    /** Epoch milliseconds. */
    lastUsedAt?: number;
    transports?: string[];
    deviceType?: 'singleDevice' | 'multiDevice';
    backedUp?: boolean;
    aaguid?: string;
}

/**
 * `PublicKeyCredentialCreationOptionsJSON` as returned by
 * `POST /auth/passkey/register/options`. Pass the object as `optionsJSON`
 * to @simplewebauthn/browser's `startRegistration({ optionsJSON })`.
 * Fields beyond the four structural ones (timeout, excludeCredentials,
 * authenticatorSelection, attestation, extensions, ...) stay reachable
 * through the index signature.
 */
export interface I_PasskeyRegistrationOptions {
    challenge: string;
    rp: { id?: string; name: string };
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: { type: 'public-key'; alg: number }[];
    timeout?: number;
    [key: string]: unknown;
}

/**
 * `PublicKeyCredentialRequestOptionsJSON` as returned by
 * `POST /auth/passkey/authn/options`. Pass as `optionsJSON` to
 * @simplewebauthn/browser's `startAuthentication({ optionsJSON })`.
 * A discoverable (usernameless) ceremony carries no `allowCredentials`;
 * the field is reachable through the index signature when present.
 */
export interface I_PasskeyAuthenticationOptions {
    challenge: string;
    rpId?: string;
    [key: string]: unknown;
}

/**
 * Structural passthrough for the output of @simplewebauthn/browser's
 * `startRegistration()` (a `RegistrationResponseJSON`). Pass it to
 * {@link docPouchClient.createPasskey} unchanged.
 */
export interface I_WebAuthnAttestationResponse {
    id: string;
    rawId?: string;
    type?: string;
    response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
}

/**
 * Structural passthrough for the output of @simplewebauthn/browser's
 * `startAuthentication()` (an `AuthenticationResponseJSON`). Pass it to
 * {@link docPouchClient.verifyPasskey} unchanged.
 */
export interface I_WebAuthnAssertionResponse {
    id: string;
    rawId?: string;
    type?: string;
    response: {
        clientDataJSON: string;
        authenticatorData: string;
        signature: string;
        userHandle?: string;
    };
}

/**
 * Result of a verified passkey sign-in ceremony (pre-login exchange).
 * The `loginToken` is short-lived (approx. 120 s), single-use and is
 * redeemed by {@link docPouchClient.loginWithPasskeyToken} or posted as
 * `__passkey_login` to the OIDC interaction URL.
 */
export interface I_PasskeyVerification {
    ok: boolean;
    loginToken: string;
    accountId: string;
    userName: string;
    isAdmin: boolean;
}

// WebSocket-related types
export type I_EventString = 'heartbeatPong' | "heartbeatPing" | "newDocument" | "newStructure" |
    "newUser" | "newType" | "removedID" | "changedDocument" | "changedStructure" | "changedUser" | "changedType" |
    "removedUser" | "removedStructure" | "removedDocument" | "removedType";

export interface I_WsMessage {
    newDocument?: I_DocumentEntry;
    newStructure?: I_DataStructure;
    newUser?: I_UserEntry;
    removedID?: string;
    changedDocument?: I_DocumentUpdate;
    changedStructure?: I_StructureUpdate;
    changedUser?: I_UserUpdate;
    confirmSubscription?: boolean;
    confirmUnsubscription?: boolean;
    heartbeatPing?: number;
    heartbeatPong?: number;
}
