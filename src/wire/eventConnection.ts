import net from 'net';
import { XdrReader } from './serialize';
import Const from './const';

const DEFAULT_ENCODING = 'utf8';

type EventCallback = (err: any, ret?: any) => void;

/**
 * One FbEventManager's view of a shared auxiliary event connection.
 *
 * Firebird keeps a single asynchronous (aux) port per attachment and routes
 * every op_event to it, tagged with the event id given in op_que_events;
 * fbclient opens that port once and keeps it until detach. Closing and
 * reopening it per event manager lets the server's teardown of the old port
 * (which writes op_dummy on the main port from another thread) interleave
 * with the reply to the next op_connect_request and corrupt the main
 * connection, so the Database shares one EventConnection between all of its
 * managers and hands each one a channel.
 */
class EventChannel {
    conn: EventConnection;
    emgr: any;
    eventcallback: EventCallback | null;
    _isClosed: boolean;
    _isOpened: boolean;
    _intentionalClose: boolean;

    constructor(conn: EventConnection) {
        this.conn = conn;
        this.emgr = null;
        this.eventcallback = null;
        this._isClosed = false;
        this._isOpened = true;
        this._intentionalClose = false;
    }

    /** Stop receiving events. The shared socket stays open for reuse. */
    release(callback?: (err?: any) => void): void {
        this._isClosed = true;
        this._isOpened = false;
        this.eventcallback = null;
        this.conn.channels.delete(this);
        if (callback) process.nextTick(callback);
    }

    throwClosed(callback?: (err: any) => void): this {
        if (callback) callback(new Error('Event Connection is closed.'));
        return this;
    }
}

class EventConnection {
    channels: Set<EventChannel>;
    db: any;
    emgr: any;
    _isClosed: boolean;
    _isOpened: boolean;
    _socket: net.Socket;
    _xdr?: XdrReader;
    error: any;
    eventcallback: ((err: any, ret?: any) => void) | null;
    _connectSettled: boolean;
    _terminalErrorReported: boolean;
    _intentionalClose: boolean;

    /**
     * Connect the auxiliary event channel: to host:port, or, when `path` is
     * given (main connection over a Unix domain socket), to that socket.
     */
    constructor(host: string, port: number, callback: ((err?: Error) => void) | undefined, db: any, path?: string) {
        var self = this;
        this.db = db;
        this.emgr = null;
        this._isClosed = false;
        this._isOpened = false;
        this._connectSettled = false;
        this._terminalErrorReported = false;
        this._intentionalClose = false;
        this.channels = new Set();
        this._socket = path ? net.createConnection({ path: path }) : net.createConnection(port, host);
        this._bind_events(path || host + ':' + port, callback);
        this.error = null;
        this.eventcallback = null;
    }

    _bind_events(target: string, callback?: (err?: Error) => void): void {
        var self = this;

        function finishConnect(err?: Error) {
            if (self._connectSettled) return;
            self._connectSettled = true;
            if (callback) callback(err);
        }

        function reportTerminalError(err: Error) {
            if (self._terminalErrorReported) return;
            self._terminalErrorReported = true;
            const wasOpened = self._isOpened;
            self.error = err;
            self._isClosed = true;
            self._isOpened = false;

            // An error during a caller-initiated shutdown is part of tearing
            // down the auxiliary socket, not a database error.
            if (!self._intentionalClose && !wasOpened) {
                finishConnect(err);
            } else if (!self._intentionalClose && self.channels.size > 0) {
                self._failChannels(err);
            } else if (!self._intentionalClose && self.eventcallback) {
                self.eventcallback(err);
            } else if (!self._intentionalClose && self.db && self.db.connection &&
                typeof self.db.connection._emitError === 'function') {
                self.db.connection._emitError(err);
            }

            if (!self._socket.destroyed) self._socket.destroy();
        }

        self._socket.on('close', function () {
            self._isClosed = true;
            if (!self._isOpened) {
                finishConnect(self.error || new Error(`Event connection to ${target} closed before connecting.`));
            } else if (!self._intentionalClose && (self.eventcallback || self._hasListeningChannel()) &&
                !self._terminalErrorReported) {
                reportTerminalError(new Error(`Event connection to ${target} closed unexpectedly.`));
            }
            self._isOpened = false;
        })

        self._socket.on('error', function (e) {
            reportTerminalError(e);
        })

        self._socket.on('connect', function () {
            self._isClosed = false;
            self._isOpened = true;
            finishConnect();
        });

        self._socket.on('data', function (data: Buffer) {
            var xdr: XdrReader, buf: Buffer | undefined;

            if (!self._xdr) {
                xdr = new XdrReader(data);
            } else {
                xdr = self._xdr;
                delete (self._xdr);
                buf = Buffer.alloc(data.length + xdr.buffer.length);
                xdr.buffer.copy(buf);
                data.copy(buf, xdr.buffer.length);
                xdr.buffer = buf;
            }

            var op_pos = xdr.pos;

            try {

                var tmp_event: Record<string, number>;
                while (xdr.pos < xdr.buffer.length) {
                    op_pos = xdr.pos;
                    do {
                        var r = xdr.readInt();
                    } while (r === Const.op_dummy);

                    switch (r) {
                        case Const.op_event:
                            xdr.readInt(); // db handle
                            // op_event always carries a payload; readArray only
                            // returns undefined for zero-length arrays
                            buf = xdr.readArray()!;
                            // first byte is always set to 1
                            tmp_event = {};
                            var pos = 1;
                            while (pos < buf.length) {
                                var len = buf.readUInt8(pos++);
                                if (pos + len + 4 > buf.length) throw new RangeError('Incomplete event payload');
                                var eventname = buf.toString(DEFAULT_ENCODING, pos, pos + len);
                                pos += len;
                                tmp_event[eventname] = buf.readInt32LE(pos);
                                pos += 4;
                            }
                            xdr.readInt64(); // ignore AST INFO
                            var event_id = xdr.readInt();
                            self._deliver(event_id, tmp_event);
                            break;
                        default:
                            reportTerminalError(new Error('Unexpected event connection opcode: ' + r));
                            return;
                    }
                }
            } catch (err) {
                if (err instanceof RangeError) { // incomplete packet case
                    xdr.buffer = xdr.buffer = xdr.buffer.slice(op_pos);
                    xdr.pos = 0;
                    self._xdr = xdr;
                } else {
                    reportTerminalError(err instanceof Error ? err : new Error(String(err)));
                }
            }
        })
    }

    /** A new channel for one event manager on this shared connection. */
    openChannel(): EventChannel {
        const channel = new EventChannel(this);
        this.channels.add(channel);
        return channel;
    }

    /** Whether a new event manager can still use this connection. */
    isUsable(): boolean {
        return this._isOpened && !this._isClosed && !this._intentionalClose && !this._socket.destroyed;
    }

    /**
     * Close the shared socket (on detach). Channels still open are closed
     * without an error: their database connection is going away.
     */
    shutdown(): void {
        this._intentionalClose = true;
        for (const channel of this.channels) {
            channel._isClosed = true;
            channel._isOpened = false;
            channel.eventcallback = null;
        }
        this.channels.clear();
        if (!this._socket.destroyed) this._socket.end();
    }

    _hasListeningChannel(): boolean {
        for (const channel of this.channels) {
            if (channel.eventcallback) return true;
        }
        return false;
    }

    _failChannels(err: Error): void {
        for (const channel of Array.from(this.channels)) {
            const callback = channel.eventcallback;
            channel._isClosed = true;
            channel._isOpened = false;
            this.channels.delete(channel);
            if (callback) callback(err);
        }
    }

    /**
     * Hand an op_event to the manager it belongs to. Shared connections route
     * by event id (an id no channel owns belongs to a cancelled subscription
     * and is dropped); a connection used directly by one manager, without
     * channels, delivers everything to it.
     */
    _deliver(eventId: number, counts: Record<string, number>): void {
        const targets: Array<{ emgr: any; eventcallback: EventCallback | null }> = [];
        if (this.channels.size > 0) {
            for (const channel of this.channels) {
                if (channel.emgr && channel.emgr.eventid === eventId) targets.push(channel);
            }
        } else if (this.emgr) {
            targets.push(this);
        }

        for (const target of targets) {
            const emgr = target.emgr;
            const changed: { name: string; count: number }[] = [];
            for (const name in counts) {
                if ((emgr.events[name] || 0) !== counts[name]) changed.push({ name, count: counts[name] });
            }
            // In the default mode, retain the existing parser-side counter
            // update. Baseline mode lets the manager apply counts only after
            // rejecting cancelled subscriptions. Never re-add an event
            // removed by unregisterEvent().
            if (!emgr._eventBaseline) {
                for (const name in counts) {
                    if (Object.prototype.hasOwnProperty.call(emgr.events, name)) emgr.events[name] = counts[name];
                }
            }
            if (target.eventcallback)
                target.eventcallback(null, { eventid: eventId, events: changed, counts });
        }
    }

    throwClosed(callback?: (err: any) => void): this {
        var err = new Error('Event Connection is closed.');
        if (callback)
            callback(err);
        return this;
    }
}

export = EventConnection;
