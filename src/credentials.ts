/***************************************
 *
 *   Credentials as functions
 *
 ***************************************/

/*
 * `user` and `password` may be functions, sync or async, called for every
 * new connection: each attach, each connection a pool opens and each
 * automatic reconnect. Rotating credentials (a secrets manager, a
 * short-lived token) then need no new pool. The connection code only ever
 * sees strings: an entry point resolves the functions into a copy of the
 * options, which keeps the functions under CREDENTIAL_SOURCE for a later
 * reconnect.
 */

export type CredentialSource = () => string | PromiseLike<string>;

const CREDENTIAL_SOURCE = Symbol('node-firebird.credentialSource');

interface Sources {
    user?: CredentialSource;
    password?: CredentialSource;
}

function sourcesOf(options: any): Sources | null {
    if (!options) return null;
    const kept: Sources | undefined = options[CREDENTIAL_SOURCE];
    if (kept) return kept;
    const user = typeof options.user === 'function' ? options.user : undefined;
    const password = typeof options.password === 'function' ? options.password : undefined;
    return user || password ? { user, password } : null;
}

/** True when `user` or `password` is a function still to be called. */
export function hasCredentialFunctions(options: any): boolean {
    return Boolean(options) && (typeof options.user === 'function' || typeof options.password === 'function');
}

function call(name: 'user' | 'password', fn: CredentialSource): Promise<string> {
    return new Promise<string>((resolve) => resolve(fn())).then((value) => {
        if (typeof value !== 'string') {
            throw new TypeError('The ' + name + ' function must return a string (or a promise of one), got ' +
                (value === null ? 'null' : typeof value));
        }
        return value;
    });
}

/**
 * Call the credential functions of `options` and pass a copy holding their
 * results. Options with string credentials, and options already resolved
 * (unless `again`), are passed through as they are, synchronously. With
 * `again`, resolved options are resolved anew from the functions they
 * came from: a reconnect uses that.
 */
export function resolveCredentials<T>(options: T, callback: (err: Error | null, resolved?: T) => void, again = false): void {
    const sources = hasCredentialFunctions(options) || again ? sourcesOf(options) : null;
    if (!sources) {
        callback(null, options);
        return;
    }
    Promise.all([
        sources.user ? call('user', sources.user) : (options as any).user,
        sources.password ? call('password', sources.password) : (options as any).password,
    ]).then(([user, password]) => {
        const resolved: any = { ...options, user, password };
        resolved[CREDENTIAL_SOURCE] = sources;
        // outside the promise: an exception in the callback must not become a rejection
        process.nextTick(callback, null, resolved);
    }, (err) => {
        process.nextTick(callback, err instanceof Error ? err : new Error(String(err)));
    });
}
