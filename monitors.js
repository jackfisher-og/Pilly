import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const UPOWER_BUS_NAME = 'org.freedesktop.UPower';
const UPOWER_OBJECT_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const UPOWER_TYPE_BATTERY = 2;
const UPOWER_STATE_CHARGING = 1;

const NM_BUS_NAME = 'org.freedesktop.NetworkManager';
const NM_OBJECT_PATH = '/org/freedesktop/NetworkManager';

const RFKILL_BUS_NAME = 'org.gnome.SettingsDaemon.Rfkill';
const RFKILL_OBJECT_PATH = '/org/gnome/SettingsDaemon/Rfkill';

const POWER_PROFILES_UPOWER_BUS = 'org.freedesktop.UPower.PowerProfiles';
const POWER_PROFILES_UPOWER_PATH = '/org/freedesktop/UPower/PowerProfiles';
const POWER_PROFILES_HADESS_BUS = 'net.hadess.PowerProfiles';
const POWER_PROFILES_HADESS_PATH = '/net/hadess/PowerProfiles';

const AIRPLANE_SUPPRESS_WINDOW_US = 700_000;

const DISPLAY_DEVICE_XML = `
<node>
  <interface name="org.freedesktop.UPower.Device">
    <property name="Type" type="u" access="read"/>
    <property name="State" type="u" access="read"/>
    <property name="Percentage" type="d" access="read"/>
    <property name="IsPresent" type="b" access="read"/>
    <property name="IconName" type="s" access="read"/>
  </interface>
</node>`;

const NM_XML = `
<node>
  <interface name="org.freedesktop.NetworkManager">
    <property name="WirelessEnabled" type="b" access="read"/>
  </interface>
</node>`;

const RFKILL_XML = `
<node>
  <interface name="org.gnome.SettingsDaemon.Rfkill">
    <property name="AirplaneMode" type="b" access="read"/>
    <property name="BluetoothAirplaneMode" type="b" access="read"/>
    <property name="BluetoothHasAirplaneMode" type="b" access="read"/>
  </interface>
</node>`;

const POWER_PROFILES_UPOWER_XML = `
<node>
  <interface name="org.freedesktop.UPower.PowerProfiles">
    <property name="ActiveProfile" type="s" access="read"/>
  </interface>
</node>`;

const POWER_PROFILES_HADESS_XML = `
<node>
  <interface name="net.hadess.PowerProfiles">
    <property name="ActiveProfile" type="s" access="read"/>
  </interface>
</node>`;

const DisplayDeviceProxy = Gio.DBusProxy.makeProxyWrapper(DISPLAY_DEVICE_XML);
const NetworkManagerProxy = Gio.DBusProxy.makeProxyWrapper(NM_XML);
const RfkillProxy = Gio.DBusProxy.makeProxyWrapper(RFKILL_XML);
const PowerProfilesUPowerProxy = Gio.DBusProxy.makeProxyWrapper(POWER_PROFILES_UPOWER_XML);
const PowerProfilesHadessProxy = Gio.DBusProxy.makeProxyWrapper(POWER_PROFILES_HADESS_XML);

const POWER_PROFILE_META = {
    'performance': {
        label: 'Performance',
        icons: ['power-profile-performance-symbolic'],
        tone: 'orange',
    },
    'balanced': {
        label: 'Balanced',
        icons: ['power-profile-balanced-symbolic'],
        tone: 'blue',
    },
    'power-saver': {
        label: 'Power Saver',
        icons: ['power-profile-power-saver-symbolic'],
        tone: 'green',
    },
};

function themedIcon(names) {
    return Gio.ThemedIcon.new_from_names(names);
}

function localIcon(extensionPath, filename, fallbackNames) {
    const file = Gio.File.new_for_path(`${extensionPath}/icons/${filename}`);
    if (file.query_exists(null))
        return new Gio.FileIcon({file});
    return themedIcon(fallbackNames);
}

function lookupSettings(schemaId) {
    const source = Gio.SettingsSchemaSource.get_default();
    if (!source?.lookup(schemaId, true))
        return null;
    return new Gio.Settings({schema_id: schemaId});
}

function volumeIconNames(pct, muted) {
    if (muted || pct <= 0)
        return ['audio-volume-muted-symbolic'];
    if (pct < 34)
        return ['audio-volume-low-symbolic', 'audio-volume-high-symbolic'];
    if (pct < 67)
        return ['audio-volume-medium-symbolic', 'audio-volume-high-symbolic'];
    return ['audio-volume-high-symbolic'];
}

export class SystemMonitors {
    constructor({extensionPath, onBatteryChange, onAction}) {
        this._extensionPath = extensionPath;
        this._onBatteryChange = onBatteryChange;
        this._onAction = onAction;
        this._destroyed = false;
        this._signals = [];
        this._cancellable = new Gio.Cancellable();

        this._lastAirplaneToggleUs = 0;

        this._initBattery();
        this._initBrightness();
        this._initAudio();
        this._initKeymap();
        this._initWifi();
        this._initRfkill();
        this._initPowerProfiles();
        this._initNightLight();
        this._initDoNotDisturb();
    }

    destroy() {
        this._destroyed = true;

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        this._unbindBrightnessScale();
        this._unbindSink();
        this._unbindSource();

        for (const {obj, id} of this._signals)
            obj.disconnect(id);
        this._signals = [];

        this._powerProxy = null;
        this._nmProxy = null;
        this._rfkillProxy = null;
        this._profilesProxy = null;
        this._mixerControl = null;
        this._colorSettings = null;
        this._notifSettings = null;
        this._onBatteryChange = null;
        this._onAction = null;
    }

    _connect(obj, signal, callback) {
        const id = obj.connect(signal, callback);
        this._signals.push({obj, id});
        return id;
    }

    _emitAction(payload) {
        if (!this._destroyed && this._onAction)
            this._onAction(payload);
    }

    _isWithinAirplaneWindow() {
        if (!this._lastAirplaneToggleUs)
            return false;
        return GLib.get_monotonic_time() - this._lastAirplaneToggleUs < AIRPLANE_SUPPRESS_WINDOW_US;
    }

    // --- Battery (UPower DisplayDevice) ---

    _initBattery() {
        this._powerProxy = new DisplayDeviceProxy(
            Gio.DBus.system,
            UPOWER_BUS_NAME,
            UPOWER_OBJECT_PATH,
            (proxy, error) => {
                if (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[Pilly] UPower proxy error: ${error.message}`);
                    return;
                }
                if (this._destroyed || proxy !== this._powerProxy)
                    return;

                this._connect(proxy, 'g-properties-changed', () => this._emitBattery());
                this._connect(proxy, 'notify::g-name-owner', () => this._emitBattery());
                this._emitBattery();
            },
            this._cancellable
        );
    }

    _emitBattery() {
        if (this._destroyed || !this._onBatteryChange)
            return;

        const proxy = this._powerProxy;
        const hasOwner = Boolean(proxy && proxy.g_name_owner !== null);
        const isLaptopBattery = Boolean(
            hasOwner && proxy.IsPresent && proxy.Type === UPOWER_TYPE_BATTERY
        );
        const isCharging = isLaptopBattery && proxy.State === UPOWER_STATE_CHARGING;
        const rawPct = hasOwner && typeof proxy.Percentage === 'number' ? proxy.Percentage : 0;
        const percentage = Math.max(0, Math.min(100, rawPct));
        const iconName = (hasOwner && proxy.IconName) || 'battery-good-charging-symbolic';

        this._onBatteryChange({isCharging, percentage, iconName});
    }

    // --- Brightness (GNOME 49+ Main.brightnessManager) ---

    _initBrightness() {
        this._brightnessScale = null;
        this._brightnessScaleSigId = 0;
        this._lastBrightnessPct = null;

        if (!Main.brightnessManager)
            return;

        this._connect(Main.brightnessManager, 'changed', () => this._bindBrightnessScale());
        this._bindBrightnessScale();
    }

    _unbindBrightnessScale() {
        if (this._brightnessScale && this._brightnessScaleSigId) {
            this._brightnessScale.disconnect(this._brightnessScaleSigId);
            this._brightnessScaleSigId = 0;
        }
        this._brightnessScale = null;
    }

    _bindBrightnessScale() {
        const scale = Main.brightnessManager?.globalScale ?? null;
        if (scale === this._brightnessScale) {
            if (scale)
                this._handleBrightnessValue(scale.value);
            return;
        }

        this._unbindBrightnessScale();
        if (!scale)
            return;

        this._brightnessScale = scale;
        const initialPct = Math.max(0, Math.min(100, Math.round(scale.value * 100)));
        if (this._lastBrightnessPct === null)
            this._lastBrightnessPct = initialPct;

        this._brightnessScaleSigId = scale.connect('notify::value', s => {
            this._handleBrightnessValue(s.value);
        });
    }

    _handleBrightnessValue(rawValue) {
        if (typeof rawValue !== 'number' || Number.isNaN(rawValue))
            return;

        const pct = Math.max(0, Math.min(100, Math.round(rawValue * 100)));
        if (this._lastBrightnessPct === null) {
            this._lastBrightnessPct = pct;
            return;
        }
        if (pct === this._lastBrightnessPct)
            return;

        this._lastBrightnessPct = pct;
        this._emitAction({
            icon: themedIcon(['display-brightness-symbolic']),
            label: `${pct}%`,
            tone: 'amber',
            level: pct / 100,
        });
    }

    // --- Audio (Volume level, Volume mute, Mic mute) ---

    _initAudio() {
        this._sink = null;
        this._sinkSigIds = [];
        this._lastSinkPct = null;
        this._lastSinkMuted = null;

        this._source = null;
        this._sourceSigIds = [];
        this._lastSourceMuted = null;

        this._mixerControl = Volume.getMixerControl();
        if (!this._mixerControl)
            return;

        this._connect(this._mixerControl, 'default-sink-changed', () => this._bindSink());
        this._connect(this._mixerControl, 'default-source-changed', () => this._bindSource());
        this._connect(this._mixerControl, 'state-changed', () => {
            this._bindSink();
            this._bindSource();
        });

        this._bindSink();
        this._bindSource();
    }

    _unbindSink() {
        if (this._sink) {
            for (const id of this._sinkSigIds)
                this._sink.disconnect(id);
        }
        this._sink = null;
        this._sinkSigIds = [];
    }

    _unbindSource() {
        if (this._source) {
            for (const id of this._sourceSigIds)
                this._source.disconnect(id);
        }
        this._source = null;
        this._sourceSigIds = [];
    }

    _sinkVolumePct(sink) {
        const maxNorm = this._mixerControl?.get_vol_max_norm() || 65536;
        return Math.max(0, Math.round((sink.volume / maxNorm) * 100));
    }

    _bindSink() {
        const sink = this._mixerControl?.get_default_sink() ?? null;
        if (sink === this._sink)
            return;

        this._unbindSink();
        if (!sink)
            return;

        this._sink = sink;
        this._lastSinkPct = this._sinkVolumePct(sink);
        this._lastSinkMuted = sink.is_muted;

        this._sinkSigIds.push(
            sink.connect('notify::is-muted', () => {
                const muted = sink.is_muted;
                if (muted === this._lastSinkMuted)
                    return;
                this._lastSinkMuted = muted;
                const pct = this._sinkVolumePct(sink);
                this._lastSinkPct = pct;

                this._emitAction({
                    icon: themedIcon(volumeIconNames(pct, muted)),
                    label: muted ? 'Muted' : 'Unmuted',
                    tone: muted ? 'red' : 'sky',
                });
            }),
            sink.connect('notify::volume', () => {
                const pct = this._sinkVolumePct(sink);
                if (pct === this._lastSinkPct)
                    return;
                this._lastSinkPct = pct;
                const muted = sink.is_muted;

                this._emitAction({
                    icon: themedIcon(volumeIconNames(pct, muted)),
                    label: `${pct}%`,
                    tone: muted ? 'red' : 'sky',
                    level: Math.min(1, pct / 100),
                });
            })
        );
    }

    _bindSource() {
        const source = this._mixerControl?.get_default_source() ?? null;
        if (source === this._source)
            return;

        this._unbindSource();
        if (!source)
            return;

        this._source = source;
        this._lastSourceMuted = source.is_muted;

        this._sourceSigIds.push(
            source.connect('notify::is-muted', () => {
                const muted = source.is_muted;
                if (muted === this._lastSourceMuted)
                    return;
                this._lastSourceMuted = muted;

                this._emitAction({
                    icon: themedIcon(
                        muted
                            ? ['microphone-sensitivity-muted-symbolic', 'audio-input-microphone-muted-symbolic']
                            : ['audio-input-microphone-symbolic']
                    ),
                    label: muted ? 'Mic Muted' : 'Mic On',
                    tone: muted ? 'rose' : 'emerald',
                });
            })
        );
    }

    // --- Caps Lock & Num Lock (Clutter Keymap) ---

    _initKeymap() {
        const keymap = Clutter.get_default_backend?.()?.get_default_seat?.()?.get_keymap?.();
        if (!keymap)
            return;

        this._lastCapsLock = keymap.get_caps_lock_state();
        this._lastNumLock = keymap.get_num_lock_state();

        this._connect(keymap, 'state-changed', () => {
            const caps = keymap.get_caps_lock_state();
            if (caps !== this._lastCapsLock) {
                this._lastCapsLock = caps;
                this._emitAction({
                    icon: localIcon(
                        this._extensionPath,
                        'pilly-caps-lock-symbolic.svg',
                        ['input-keyboard-symbolic']
                    ),
                    label: caps ? 'Caps Lock On' : 'Caps Lock Off',
                    tone: caps ? 'violet' : 'muted',
                });
            }

            const num = keymap.get_num_lock_state();
            if (num !== this._lastNumLock) {
                this._lastNumLock = num;
                this._emitAction({
                    icon: localIcon(
                        this._extensionPath,
                        'pilly-num-lock-symbolic.svg',
                        ['input-keyboard-symbolic']
                    ),
                    label: num ? 'Num Lock On' : 'Num Lock Off',
                    tone: num ? 'teal' : 'muted',
                });
            }
        });
    }

    // --- Wi-Fi (NetworkManager) ---

    _initWifi() {
        this._lastWifiEnabled = null;
        this._nmProxy = new NetworkManagerProxy(
            Gio.DBus.system,
            NM_BUS_NAME,
            NM_OBJECT_PATH,
            (proxy, error) => {
                if (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[Pilly] NetworkManager proxy error: ${error.message}`);
                    return;
                }
                if (this._destroyed || proxy !== this._nmProxy || proxy.g_name_owner === null)
                    return;

                this._lastWifiEnabled = Boolean(proxy.WirelessEnabled);
                this._connect(proxy, 'g-properties-changed', () => {
                    if (proxy.g_name_owner === null)
                        return;
                    const enabled = Boolean(proxy.WirelessEnabled);
                    if (enabled === this._lastWifiEnabled)
                        return;
                    this._lastWifiEnabled = enabled;

                    if (this._isWithinAirplaneWindow())
                        return;

                    this._emitAction({
                        icon: themedIcon(
                            enabled
                                ? ['network-wireless-signal-excellent-symbolic', 'network-wireless-symbolic']
                                : ['network-wireless-offline-symbolic', 'network-wireless-disabled-symbolic']
                        ),
                        label: enabled ? 'Wi-Fi On' : 'Wi-Fi Off',
                        tone: enabled ? 'blue' : 'muted',
                    });
                });
            },
            this._cancellable
        );
    }

    // --- Bluetooth & Aeroplane Mode (gsd-rfkill) ---

    _initRfkill() {
        this._lastAirplaneMode = null;
        this._lastBtEnabled = null;

        this._rfkillProxy = new RfkillProxy(
            Gio.DBus.session,
            RFKILL_BUS_NAME,
            RFKILL_OBJECT_PATH,
            (proxy, error) => {
                if (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[Pilly] Rfkill proxy error: ${error.message}`);
                    return;
                }
                if (this._destroyed || proxy !== this._rfkillProxy || proxy.g_name_owner === null)
                    return;

                this._lastAirplaneMode = Boolean(proxy.AirplaneMode);
                this._lastBtEnabled = !proxy.BluetoothAirplaneMode;

                this._connect(proxy, 'g-properties-changed', () => {
                    if (proxy.g_name_owner === null)
                        return;

                    const airplane = Boolean(proxy.AirplaneMode);
                    const btEnabled = !proxy.BluetoothAirplaneMode;

                    if (airplane !== this._lastAirplaneMode) {
                        this._lastAirplaneMode = airplane;
                        this._lastBtEnabled = btEnabled;
                        this._lastAirplaneToggleUs = GLib.get_monotonic_time();

                        this._emitAction({
                            icon: themedIcon(['airplane-mode-symbolic']),
                            label: airplane ? 'Aeroplane On' : 'Aeroplane Off',
                            tone: airplane ? 'orange' : 'muted',
                        });
                        return;
                    }

                    if (proxy.BluetoothHasAirplaneMode !== false && btEnabled !== this._lastBtEnabled) {
                        this._lastBtEnabled = btEnabled;
                        if (this._isWithinAirplaneWindow())
                            return;

                        this._emitAction({
                            icon: themedIcon(
                                btEnabled
                                    ? ['bluetooth-active-symbolic', 'bluetooth-symbolic']
                                    : ['bluetooth-disabled-symbolic', 'bluetooth-offline-symbolic']
                            ),
                            label: btEnabled ? 'Bluetooth On' : 'Bluetooth Off',
                            tone: btEnabled ? 'indigo' : 'muted',
                        });
                    }
                });
            },
            this._cancellable
        );
    }

    // --- Power Mode (power-profiles-daemon) ---

    _initPowerProfiles() {
        this._lastPowerProfile = null;
        this._connectPowerProfiles(
            PowerProfilesUPowerProxy,
            POWER_PROFILES_UPOWER_BUS,
            POWER_PROFILES_UPOWER_PATH,
            true
        );
    }

    _connectPowerProfiles(ProxyClass, busName, objectPath, allowFallback) {
        this._profilesProxy = new ProxyClass(
            Gio.DBus.system,
            busName,
            objectPath,
            (proxy, error) => {
                if (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[Pilly] PowerProfiles proxy error: ${error.message}`);
                    return;
                }
                if (this._destroyed || proxy !== this._profilesProxy)
                    return;

                if (proxy.g_name_owner === null) {
                    if (allowFallback) {
                        this._connectPowerProfiles(
                            PowerProfilesHadessProxy,
                            POWER_PROFILES_HADESS_BUS,
                            POWER_PROFILES_HADESS_PATH,
                            false
                        );
                    }
                    return;
                }

                this._lastPowerProfile = proxy.ActiveProfile || null;
                this._connect(proxy, 'g-properties-changed', () => {
                    if (proxy.g_name_owner === null)
                        return;
                    const profile = proxy.ActiveProfile;
                    if (!profile || profile === this._lastPowerProfile)
                        return;
                    this._lastPowerProfile = profile;

                    const meta = POWER_PROFILE_META[profile] ?? {
                        label: profile,
                        icons: ['power-profile-balanced-symbolic'],
                        tone: 'blue',
                    };
                    this._emitAction({
                        icon: themedIcon(meta.icons),
                        label: meta.label,
                        tone: meta.tone,
                    });
                });
            },
            this._cancellable
        );
    }

    // --- Night Light (GSettings) ---

    _initNightLight() {
        this._colorSettings = lookupSettings('org.gnome.settings-daemon.plugins.color');
        if (!this._colorSettings)
            return;

        this._lastNightLight = this._colorSettings.get_boolean('night-light-enabled');
        this._connect(this._colorSettings, 'changed::night-light-enabled', () => {
            const enabled = this._colorSettings.get_boolean('night-light-enabled');
            if (enabled === this._lastNightLight)
                return;
            this._lastNightLight = enabled;

            this._emitAction({
                icon: themedIcon(
                    enabled
                        ? ['night-light-symbolic']
                        : ['night-light-disabled-symbolic', 'night-light-symbolic']
                ),
                label: enabled ? 'Night Light On' : 'Night Light Off',
                tone: enabled ? 'amber' : 'muted',
            });
        });
    }

    // --- Do Not Disturb (GSettings) ---

    _initDoNotDisturb() {
        this._notifSettings = lookupSettings('org.gnome.desktop.notifications');
        if (!this._notifSettings)
            return;

        this._lastDnd = !this._notifSettings.get_boolean('show-banners');
        this._connect(this._notifSettings, 'changed::show-banners', () => {
            const dnd = !this._notifSettings.get_boolean('show-banners');
            if (dnd === this._lastDnd)
                return;
            this._lastDnd = dnd;

            this._emitAction({
                icon: themedIcon(
                    dnd
                        ? ['notifications-disabled-symbolic']
                        : ['preferences-system-notifications-symbolic', 'bell-symbolic']
                ),
                label: dnd ? 'DND On' : 'DND Off',
                tone: dnd ? 'purple' : 'muted',
            });
        });
    }
}
