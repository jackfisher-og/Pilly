import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const DBUS_XML = `
<node>
  <interface name="org.freedesktop.DBus">
    <method name="ListNames">
      <arg type="as" direction="out"/>
    </method>
    <signal name="NameOwnerChanged">
      <arg type="s"/>
      <arg type="s"/>
      <arg type="s"/>
    </signal>
  </interface>
</node>`;

const MPRIS_ROOT_XML = `
<node>
  <interface name="org.mpris.MediaPlayer2">
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
  </interface>
</node>`;

const MPRIS_PLAYER_XML = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="PlayPause"/>
    <method name="Seek">
      <arg type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg type="o" direction="in"/>
      <arg type="x" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg type="x"/>
    </signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
  </interface>
</node>`;

const DBusProxy = Gio.DBusProxy.makeProxyWrapper(DBUS_XML);
const MprisRootProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_ROOT_XML);
const MprisPlayerProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_PLAYER_XML);

const FALLBACK_ICON_NAMES = ['audio-x-generic-symbolic', 'multimedia-player-symbolic'];

function unpackVariant(value) {
    if (value === null || value === undefined)
        return value;
    if (typeof value.recursiveUnpack === 'function')
        return value.recursiveUnpack();
    if (typeof value.deepUnpack === 'function')
        return unpackVariant(value.deepUnpack());
    if (Array.isArray(value))
        return value.map(unpackVariant);
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value))
            out[k] = unpackVariant(v);
        return out;
    }
    return value;
}

function extractAppIcon(app) {
    if (!app)
        return null;
    try {
        const icon = app.get_icon?.() ?? app.get_app_info()?.get_icon() ?? null;
        if (icon)
            return icon;
    } catch {
        // Ignore and try fallback
    }
    try {
        return app.get_app_info()?.get_icon() ?? null;
    } catch {
        return null;
    }
}

function getParentPid(pid) {
    try {
        const file = Gio.File.new_for_path(`/proc/${pid}/status`);
        const [ok, contents] = file.load_contents(null);
        if (!ok)
            return 0;
        const text = new TextDecoder('utf-8').decode(contents);
        const match = text.match(/^PPid:\s*(\d+)/m);
        return match ? parseInt(match[1], 10) : 0;
    } catch {
        return 0;
    }
}

function resolveAppByPid(pid) {
    if (!pid || pid <= 1)
        return null;

    const tracker = Shell.WindowTracker.get_default();
    let cur = pid;
    for (let depth = 0; depth < 5 && cur > 1; depth++) {
        const app = tracker.get_app_from_pid(cur);
        if (app) {
            const icon = extractAppIcon(app);
            if (icon)
                return icon;
        }
        const parent = getParentPid(cur);
        if (!parent || parent === cur)
            break;
        cur = parent;
    }
    return null;
}

function resolveAppIcon(desktopEntry, identity, busName, pid = 0) {
    // 1. Exact PID -> running window app match (most reliable for browsers & Flatpaks)
    if (pid > 1) {
        const pidIcon = resolveAppByPid(pid);
        if (pidIcon)
            return pidIcon;
    }

    const appSys = Shell.AppSystem.get_default();

    const tryLookup = id => {
        if (!id)
            return null;
        const clean = id.trim();
        if (!clean)
            return null;
        const withExt = clean.endsWith('.desktop') ? clean : `${clean}.desktop`;
        const app =
            appSys.lookup_app(withExt) ||
            appSys.lookup_heuristic_basename?.(withExt) ||
            appSys.lookup_app(withExt.toLowerCase()) ||
            appSys.lookup_heuristic_basename?.(withExt.toLowerCase());
        return extractAppIcon(app);
    };

    // 2. Direct lookup via DesktopEntry
    if (desktopEntry) {
        const icon = tryLookup(desktopEntry);
        if (icon)
            return icon;
    }

    // 3. Direct lookup via bus name suffix (e.g. org.mpris.MediaPlayer2.firefox.instance_1_2)
    const suffix = busName.startsWith(MPRIS_PREFIX)
        ? busName.slice(MPRIS_PREFIX.length).split('.')[0]
        : '';

    if (suffix) {
        const icon = tryLookup(suffix);
        if (icon)
            return icon;
    }

    // 4. Match against currently running apps (handling Chromium-family browsers too)
    const needles = [desktopEntry, identity, suffix]
        .filter(s => typeof s === 'string' && s.trim().length > 0)
        .map(s => s.trim().toLowerCase());

    if (suffix.toLowerCase() === 'chromium')
        needles.push('chrome', 'brave', 'vivaldi', 'edge', 'opera', 'helium');

    if (needles.length > 0) {
        for (const app of appSys.get_running()) {
            const appId = (app.get_id() || '').toLowerCase();
            const appName = (app.get_name() || '').toLowerCase();
            const matched = needles.some(n =>
                (appId && appId.includes(n)) ||
                (appName && (appName.includes(n) || n.includes(appName)))
            );
            if (matched) {
                const icon = extractAppIcon(app);
                if (icon)
                    return icon;
            }
        }
    }

    // 5. Search installed .desktop entries (catches Flatpak reverse-DNS IDs like com.spotify.Client.desktop)
    for (const query of [desktopEntry, identity, suffix]) {
        if (!query || query.trim().length < 2)
            continue;
        try {
            const groups = Shell.AppSystem.search(query.trim());
            for (const group of groups) {
                for (const desktopId of group) {
                    const icon = extractAppIcon(appSys.lookup_app(desktopId));
                    if (icon)
                        return icon;
                }
            }
        } catch {
            // Continue to next strategy
        }
    }

    return null;
}

class MprisPlayer {
    constructor(busName, cancellable, onChange) {
        this.busName = busName;
        this._cancellable = cancellable;
        this._onChange = onChange;
        this._destroyed = false;
        this._signals = [];

        this.identity = '';
        this.desktopEntry = '';
        this.playbackStatus = 'Stopped';
        this.title = '';
        this.artist = '';
        this.trackId = null;
        this.lengthUs = 0;
        this.canGoNext = false;
        this.canGoPrevious = false;
        this.canPlay = false;
        this.canPause = false;
        this.canSeek = false;
        this._pid = 0;
        this._hasResolvedAppIcon = false;
        this.appIcon = Gio.ThemedIcon.new_from_names(FALLBACK_ICON_NAMES);
        this.lastActivityUs = 0;

        this._basePositionUs = 0;
        this._baseTimestampUs = GLib.get_monotonic_time();

        this._resolvePid();
        this._refreshAppIcon();

        this._rootProxy = new MprisRootProxy(
            Gio.DBus.session,
            busName,
            MPRIS_PATH,
            (proxy, error) => {
                if (error || this._destroyed || proxy !== this._rootProxy)
                    return;
                this._readRootProps();
                this._connect(proxy, 'g-properties-changed', () => {
                    this._readRootProps();
                    this._onChange?.(this);
                });
                this._onChange?.(this);
            },
            cancellable
        );

        this._playerProxy = new MprisPlayerProxy(
            Gio.DBus.session,
            busName,
            MPRIS_PATH,
            (proxy, error) => {
                if (error || this._destroyed || proxy !== this._playerProxy)
                    return;
                this._readPlayerProps();
                this.refreshPosition();

                this._connect(proxy, 'g-properties-changed', () => {
                    const prevStatus = this.playbackStatus;
                    const prevTitle = this.title;
                    const prevLength = this.lengthUs;
                    const prevTrackId = this.trackId;
                    this._readPlayerProps();
                    if (
                        this.playbackStatus !== prevStatus ||
                        this.title !== prevTitle ||
                        this.lengthUs !== prevLength ||
                        this.trackId !== prevTrackId
                    )
                        this.refreshPosition();
                    this._onChange?.(this);
                });

                const seekId = proxy.connectSignal('Seeked', (_p, _sender, [posUs]) => {
                    if (this._destroyed)
                        return;
                    this._basePositionUs = Math.max(0, Number(posUs) || 0);
                    this._baseTimestampUs = GLib.get_monotonic_time();
                    this._onChange?.(this);
                });
                this._signals.push({obj: proxy, id: seekId, isDbusSignal: true});

                this._onChange?.(this);
            },
            cancellable
        );
    }

    destroy() {
        this._destroyed = true;
        for (const sig of this._signals) {
            if (sig.isDbusSignal)
                sig.obj.disconnectSignal(sig.id);
            else
                sig.obj.disconnect(sig.id);
        }
        this._signals = [];
        this._rootProxy = null;
        this._playerProxy = null;
        this._onChange = null;
    }

    _connect(obj, signal, cb) {
        const id = obj.connect(signal, cb);
        this._signals.push({obj, id, isDbusSignal: false});
    }

    _resolvePid() {
        Gio.DBus.session.call(
            DBUS_NAME,
            DBUS_PATH,
            DBUS_NAME,
            'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [this.busName]),
            new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE,
            1500,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [pid] = reply.deepUnpack();
                    this._pid = Number(pid) || 0;
                    if (this._refreshAppIcon())
                        this._onChange?.(this);
                } catch {
                    // Ignore if PID unavailable
                }
            }
        );
    }

    _refreshAppIcon() {
        const resolved = resolveAppIcon(this.desktopEntry, this.identity, this.busName, this._pid);
        if (resolved) {
            this.appIcon = resolved;
            this._hasResolvedAppIcon = true;
            return true;
        }
        return false;
    }

    _readRootProps() {
        if (!this._rootProxy)
            return;
        this.identity = this._rootProxy.Identity || '';
        this.desktopEntry = this._rootProxy.DesktopEntry || '';
        this._refreshAppIcon();
    }

    _readPlayerProps() {
        const p = this._playerProxy;
        if (!p)
            return;

        const prevStatus = this.playbackStatus;
        this.playbackStatus = p.PlaybackStatus || 'Stopped';
        this.canGoNext = Boolean(p.CanGoNext);
        this.canGoPrevious = Boolean(p.CanGoPrevious);
        this.canPlay = Boolean(p.CanPlay);
        this.canPause = Boolean(p.CanPause);
        this.canSeek = Boolean(p.CanSeek);

        const rawMeta = p.Metadata;
        const meta = rawMeta ? unpackVariant(rawMeta) : {};

        const rawTitle = meta['xesam:title'];
        this.title = typeof rawTitle === 'string' ? rawTitle.trim() : '';

        const rawArtist = meta['xesam:artist'];
        if (Array.isArray(rawArtist))
            this.artist = rawArtist.filter(Boolean).join(', ');
        else if (typeof rawArtist === 'string')
            this.artist = rawArtist.trim();
        else
            this.artist = '';

        const rawTrackId = meta['mpris:trackid'];
        this.trackId = typeof rawTrackId === 'string' && rawTrackId.startsWith('/')
            ? rawTrackId
            : null;

        const rawLen = meta['mpris:length'];
        this.lengthUs = Math.max(0, Number(rawLen) || 0);

        if (!this._hasResolvedAppIcon)
            this._refreshAppIcon();

        if (this.playbackStatus === 'Playing') {
            this.lastActivityUs = GLib.get_monotonic_time();
            if (prevStatus !== 'Playing')
                this._baseTimestampUs = GLib.get_monotonic_time();
        } else if (prevStatus === 'Playing') {
            this._basePositionUs = this.getPositionUs();
            this._baseTimestampUs = GLib.get_monotonic_time();
        }
    }

    get isPlaying() {
        return this.playbackStatus === 'Playing';
    }

    get isAvailable() {
        return this.playbackStatus === 'Playing' || this.playbackStatus === 'Paused';
    }

    get displayTitle() {
        if (this.title)
            return this.title;
        if (this.identity)
            return this.identity;
        return 'Media';
    }

    getPositionUs() {
        let pos = this._basePositionUs;
        if (this.isPlaying) {
            const elapsed = Math.max(0, GLib.get_monotonic_time() - this._baseTimestampUs);
            pos += elapsed;
        }
        if (this.lengthUs > 0)
            pos = Math.min(this.lengthUs, pos);
        return Math.max(0, pos);
    }

    refreshPosition() {
        if (this._destroyed)
            return;
        Gio.DBus.session.call(
            this.busName,
            MPRIS_PATH,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            1500,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [inner] = reply.deepUnpack();
                    const posUs = Number(unpackVariant(inner)) || 0;
                    this._basePositionUs = Math.max(0, posUs);
                    this._baseTimestampUs = GLib.get_monotonic_time();
                    this._onChange?.(this);
                } catch {
                    // Some players omit Position; ignore silently
                }
            }
        );
    }

    playPause() {
        this._playerProxy?.PlayPauseRemote?.(() => {});
    }

    next() {
        this._playerProxy?.NextRemote?.(() => {});
    }

    previous() {
        this._playerProxy?.PreviousRemote?.(() => {});
    }

    seekToFraction(fraction) {
        if (!this._playerProxy || !this.canSeek || this.lengthUs <= 0)
            return;

        const clamped = Math.max(0, Math.min(1, fraction));
        const targetUs = Math.round(clamped * this.lengthUs);

        if (this.trackId) {
            this._playerProxy.SetPositionRemote(this.trackId, targetUs, () => {});
        } else {
            const deltaUs = targetUs - this.getPositionUs();
            this._playerProxy.SeekRemote(deltaUs, () => {});
        }

        this._basePositionUs = targetUs;
        this._baseTimestampUs = GLib.get_monotonic_time();
        this._onChange?.(this);
    }
}

export class MediaController {
    constructor(onChange) {
        this._onChange = onChange;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._players = new Map();
        this._activeBusName = null;
        this._dbusProxy = null;
        this._nameOwnerSigId = 0;
        this._syncTimerId = 0;

        this._initDBus();
    }

    destroy() {
        this._destroyed = true;

        if (this._syncTimerId) {
            GLib.Source.remove(this._syncTimerId);
            this._syncTimerId = 0;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._dbusProxy && this._nameOwnerSigId) {
            this._dbusProxy.disconnectSignal(this._nameOwnerSigId);
            this._nameOwnerSigId = 0;
        }
        this._dbusProxy = null;

        for (const player of this._players.values())
            player.destroy();
        this._players.clear();
        this._activeBusName = null;
        this._onChange = null;
    }

    _initDBus() {
        this._dbusProxy = new DBusProxy(
            Gio.DBus.session,
            DBUS_NAME,
            DBUS_PATH,
            (proxy, error) => {
                if (error || this._destroyed || proxy !== this._dbusProxy)
                    return;

                this._nameOwnerSigId = proxy.connectSignal(
                    'NameOwnerChanged',
                    (_p, _sender, [name, _oldOwner, newOwner]) => {
                        if (this._destroyed || !name?.startsWith(MPRIS_PREFIX))
                            return;
                        if (newOwner)
                            this._addPlayer(name);
                        else
                            this._removePlayer(name);
                    }
                );

                proxy.ListNamesRemote(([names], listErr) => {
                    if (listErr || this._destroyed || !Array.isArray(names))
                        return;
                    for (const name of names) {
                        if (name.startsWith(MPRIS_PREFIX))
                            this._addPlayer(name);
                    }
                });
            },
            this._cancellable
        );
    }

    _addPlayer(busName) {
        if (this._players.has(busName))
            return;
        const player = new MprisPlayer(busName, this._cancellable, () => this._updateActive());
        this._players.set(busName, player);
    }

    _removePlayer(busName) {
        const player = this._players.get(busName);
        if (!player)
            return;
        this._players.delete(busName);
        player.destroy();
        if (this._activeBusName === busName)
            this._activeBusName = null;
        this._updateActive();
    }

    _pickActivePlayer() {
        let bestPlaying = null;
        let bestPaused = null;

        for (const player of this._players.values()) {
            if (player.isPlaying) {
                if (!bestPlaying || player.lastActivityUs >= bestPlaying.lastActivityUs)
                    bestPlaying = player;
            } else if (player.isAvailable) {
                if (!bestPaused || player.lastActivityUs >= bestPaused.lastActivityUs)
                    bestPaused = player;
            }
        }

        if (bestPlaying)
            return bestPlaying;

        // Keep the previously active player if it's still paused
        if (this._activeBusName) {
            const current = this._players.get(this._activeBusName);
            if (current?.isAvailable)
                return current;
        }

        return bestPaused;
    }

    _updateActive() {
        if (this._destroyed)
            return;

        const active = this._pickActivePlayer();
        const prevBus = this._activeBusName;
        this._activeBusName = active?.busName ?? null;

        if (active && active.busName !== prevBus)
            active.refreshPosition();

        this._ensureSyncTimer(Boolean(active?.isPlaying));
        this._onChange?.(this.getState());
    }

    _ensureSyncTimer(shouldRun) {
        if (shouldRun && !this._syncTimerId) {
            this._syncTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                if (this._destroyed) {
                    this._syncTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const active = this._getActivePlayer();
                if (!active?.isPlaying) {
                    this._syncTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                active.refreshPosition();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!shouldRun && this._syncTimerId) {
            GLib.Source.remove(this._syncTimerId);
            this._syncTimerId = 0;
        }
    }

    _getActivePlayer() {
        return this._activeBusName ? this._players.get(this._activeBusName) ?? null : null;
    }

    refreshActivePosition() {
        this._getActivePlayer()?.refreshPosition();
    }

    getState() {
        const player = this._getActivePlayer();
        if (!player || !player.isAvailable) {
            return {
                available: false,
                isPlaying: false,
                title: '',
                artist: '',
                appName: '',
                appIcon: Gio.ThemedIcon.new_from_names(FALLBACK_ICON_NAMES),
                lengthUs: 0,
                positionUs: 0,
                canGoNext: false,
                canGoPrevious: false,
                canPlayPause: false,
                canSeek: false,
            };
        }

        return {
            available: true,
            isPlaying: player.isPlaying,
            title: player.displayTitle,
            artist: player.artist,
            appName: player.identity,
            appIcon: player.appIcon,
            lengthUs: player.lengthUs,
            positionUs: player.getPositionUs(),
            canGoNext: player.canGoNext,
            canGoPrevious: player.canGoPrevious,
            canPlayPause: player.canPlay || player.canPause,
            canSeek: player.canSeek,
        };
    }

    playPause() {
        this._getActivePlayer()?.playPause();
    }

    next() {
        this._getActivePlayer()?.next();
    }

    previous() {
        this._getActivePlayer()?.previous();
    }

    seekToFraction(fraction) {
        this._getActivePlayer()?.seekToFraction(fraction);
    }
}
