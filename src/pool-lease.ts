/***************************************
 *
 *   Per-checkout pool leases
 *
 ***************************************/

import { makeSqlTag } from './sql-template';

/**
 * Methods that stay usable on a released lease: they don't touch the
 * session (listener bookkeeping on the EventEmitter, escaping a literal).
 */
const ALWAYS_ALLOWED = new Set<PropertyKey>([
    'on', 'once', 'off', 'addListener', 'prependListener', 'prependOnceListener',
    'removeListener', 'removeAllListeners', 'listeners', 'rawListeners',
    'listenerCount', 'eventNames', 'emit', 'getMaxListeners', 'setMaxListeners',
    'escape', 'constructor',
]);

/** Methods that return a promise rather than taking a callback. */
const PROMISE_METHODS = new Set<PropertyKey>(['withTransaction', 'withConnection']);

export function releasedError(): Error {
    const err: any = new Error('Connection has been released to the pool: this lease can no longer be used');
    err.code = 'FIREBIRD_CONNECTION_RELEASED';
    return err;
}

/** Report err the way method `prop` reports errors: promise, callback or throw. */
function fail(prop: PropertyKey, args: any[]): any {
    const err = releasedError();
    if ((typeof prop === 'string' && prop.endsWith('Async')) || PROMISE_METHODS.has(prop)) {
        return Promise.reject(err);
    }
    const last = args[args.length - 1];
    if (typeof last === 'function') {
        process.nextTick(last, err);
        return undefined;
    }
    throw err;
}

/**
 * Wrap a pooled Database in a lease for one checkout. Until its detach() the
 * lease behaves like the Database itself (it is a Proxy over it, so
 * `instanceof` and every property work). Its detach() returns the
 * connection to the pool once; afterwards every method fails with
 * FIREBIRD_CONNECTION_RELEASED, so a reference kept by the previous borrower
 * cannot run statements in the next borrower's session, and a second
 * detach() is a no-op instead of releasing someone else's checkout.
 *
 * Objects already obtained through the lease (transactions, statements,
 * streams) are not wrapped.
 */
export function createLease<T extends object>(db: T): T {
    let released = false;
    const wrappers = new Map<PropertyKey, Function>();
    let sqlTag: any;
    let proxy: any;

    function detach(this: any, callback?: any, ...rest: any[]) {
        if (released) {
            if (typeof callback === 'function') process.nextTick(callback);
            return proxy;
        }
        released = true;
        (db as any).detach(callback, ...rest);
        return proxy;
    }

    function detachAsync(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            detach((err?: any) => err ? reject(err) : resolve());
        });
    }

    proxy = new Proxy(db, {
        get(target: any, prop, _receiver) {
            if (prop === 'detach') return detach;
            if (prop === 'detachAsync') return detachAsync;
            if (prop === 'released') return released;
            if (prop === 'sql') {
                // the Database caches its own tag, bound to itself; give the
                // lease a tag that runs through the lease
                return sqlTag || (sqlTag = makeSqlTag((text, params, options) =>
                    proxy.queryAsync(text, params, { ...options, namedPlaceholders: false })));
            }
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function' || ALWAYS_ALLOWED.has(prop)) {
                return typeof value === 'function' ? value.bind(target) : value;
            }
            let wrapper = wrappers.get(prop);
            if (!wrapper) {
                wrapper = function (this: any, ...args: any[]) {
                    if (released) return fail(prop, args);
                    const result = value.apply(target, args);
                    // chainable methods return the Database: keep the lease
                    return result === target ? proxy : result;
                };
                wrappers.set(prop, wrapper);
            }
            return wrapper;
        },
    });
    return proxy;
}
