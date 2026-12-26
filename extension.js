import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {UtilitiesHub} from './hub.js';
import {MediaController} from './media.js';
import {SystemMonitors} from './monitors.js';
import {AudioWaveformMonitor} from './waveform.js';

// Vertical gap between the top edge of the screen and the pill.
const TOP_GAP_PX = 4;

// Logical dimensions of the compact pill, hover-expanded card, and clicked utilities hub.
const COMPACT_WIDTH_PX = 180;
const COMPACT_HEIGHT_PX = 30;
const NOTIF_WIDTH_PX = 310;
const NOTIF_HEIGHT_PX = 40;
const EXPANDED_WIDTH_PX = 340;
const EXPANDED_HEIGHT_PX = 104;
const HUB_WIDTH_PX = 700;
const HUB_HEIGHT_PX = 440;
const EXPAND_ANIMATION_MS = 200;
const PAGE_SLIDE_ANIMATION_MS = 220;
const HOVER_LEAVE_DELAY_MS = 120;
const NOTIF_DURATION_MS = 4000;
const NOTIF_LEAVE_HIDE_MS = 600;

// Scroll thresholds for swapping expanded views via mouse wheel or trackpad.
const SMOOTH_SCROLL_THRESHOLD = 0.6;
const SCROLL_COOLDOWN_US = 320_000;
const SCROLL_RESET_IDLE_MS = 250;

// How long compact action views stay visible before returning to idle.
const HUD_DURATION_MS = 1800;

// Window during which a recent monitor event suppresses duplicate OSD fallback rendering.
const MONITOR_DEDUP_WINDOW_US = 200_000;

const TONE_RGB = {
    amber: [0.984, 0.749, 0.141],
    sky: [0.220, 0.741, 0.973],
    red: [0.973, 0.443, 0.443],
    rose: [0.984, 0.443, 0.522],
    emerald: [0.204, 0.827, 0.600],
    violet: [0.655, 0.545, 0.980],
    teal: [0.176, 0.831, 0.749],
    blue: [0.376, 0.647, 0.980],
    indigo: [0.506, 0.549, 0.973],
    orange: [0.984, 0.573, 0.235],
    green: [0.290, 0.871, 0.502],
    purple: [0.753, 0.518, 0.988],
    muted: [0.580, 0.639, 0.722],
};

// Vibrant sky -> indigo -> violet gradient across the 6 reactive waveform bars.
const WAVEFORM_BAR_COLORS = [
    [0.220, 0.741, 0.973],
    [0.320, 0.680, 0.978],
    [0.440, 0.610, 0.980],
    [0.545, 0.545, 0.980],
    [0.655, 0.530, 0.984],
    [0.753, 0.518, 0.988],
];

function iconCandidates(icon) {
    if (!icon)
        return [];
    if (typeof icon === 'string')
        return [icon];
    const names = typeof icon.get_names === 'function' ? icon.get_names() : [];
    const candidates = [...names];
    if (typeof icon.to_string === 'function') {
        const str = icon.to_string();
        if (str)
            candidates.push(str);
    }
    return candidates;
}

function isSuppressedOsdIcon(icon) {
    return iconCandidates(icon).some(name => {
        if (name.includes('brightness') && !name.includes('keyboard'))
            return true;
        return (
            name.includes('audio-volume-') ||
            name.includes('microphone-') ||
            name.includes('audio-input-microphone')
        );
    });
}

function extractOsdCall(args) {
    const iconIdx = args.findIndex(
        a => a && (a instanceof Gio.Icon || typeof a.get_names === 'function')
    );
    if (iconIdx !== -1)
        return {icon: args[iconIdx], level: args[iconIdx + 2]};

    const objArg = args.find(a => a && typeof a === 'object' && a.icon);
    if (objArg)
        return {icon: objArg.icon, level: objArg.level};

    return {icon: null, level: null};
}

function timeOfDayMeta(hour) {
    if (hour >= 5 && hour <= 9) {
        return {
            filename: 'pilly-tod-sunrise-symbolic.svg',
            fallback: ['weather-clear-symbolic'],
            styleClass: 'pilly-tod-sunrise',
        };
    }
    if (hour >= 10 && hour <= 16) {
        return {
            filename: 'pilly-tod-day-symbolic.svg',
            fallback: ['weather-few-clouds-symbolic', 'weather-clear-symbolic'],
            styleClass: 'pilly-tod-day',
        };
    }
    if (hour >= 17 && hour <= 19) {
        return {
            filename: 'pilly-tod-sunset-symbolic.svg',
            fallback: ['weather-clear-symbolic'],
            styleClass: 'pilly-tod-sunset',
        };
    }
    return {
        filename: 'pilly-tod-night-symbolic.svg',
        fallback: ['weather-clear-night-symbolic'],
        styleClass: 'pilly-tod-night',
    };
}

function ordinalSuffix(day) {
    const mod100 = day % 100;
    if (mod100 >= 11 && mod100 <= 13)
        return 'th';
    switch (day % 10) {
    case 1:
        return 'st';
    case 2:
        return 'nd';
    case 3:
        return 'rd';
    default:
        return 'th';
    }
}

function resolveNotificationIcon(source, notification) {
    try {
        const appIcon = source?.app?.get_icon?.() ?? source?.app?.get_app_info?.()?.get_icon?.();
        if (appIcon)
            return appIcon;
    } catch {
        // Fall through
    }
    if (source?.icon)
        return source.icon;
    if (notification?.gicon)
        return notification.gicon;
    if (source?.iconName)
        return Gio.ThemedIcon.new_from_names([source.iconName, 'preferences-system-notifications-symbolic']);
    return Gio.ThemedIcon.new_from_names(['preferences-system-notifications-symbolic']);
}

function lookupSettingsSchema(schemaId) {
    const source = Gio.SettingsSchemaSource.get_default();
    if (!source?.lookup(schemaId, true))
        return null;
    return new Gio.Settings({schema_id: schemaId});
}

function formatDuration(us) {
    const totalSec = Math.max(0, Math.floor(us / 1_000_000));
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad2 = n => String(n).padStart(2, '0');
    if (hours > 0)
        return `${hours}:${pad2(mins)}:${pad2(secs)}`;
    return `${mins}:${pad2(secs)}`;
}

export default class PillyExtension extends Extension {
    enable() {
        this._signals = [];
        this._batteryPercentage = 0;
        this._isCharging = false;
        this._isExpanded = false;
        this._isHubOpen = false;
        this._isNotifShowing = false;
        this._activeExpandedPage = 'time';
        this._showDateInPill = false;
        this._settings = this.getSettings();
        this._showDateInPill = this._settings.get_boolean('show-date-in-pill');
        this._connect(this._settings, 'changed::show-date-in-pill', () => {
            this._showDateInPill = this._settings.get_boolean('show-date-in-pill');
            this._updateClock();
        });
        this._notifSettings = lookupSettingsSchema('org.gnome.desktop.notifications');
        this._notifTimeoutId = 0;
        this._notifSources = new Map();
        this._seenNotifications = new WeakSet();
        this._activeNotification = null;
        this._activeNotifSource = null;
        this._hudTimeoutId = 0;
        this._hoverLeaveTimeoutId = 0;
        this._mediaTickId = 0;
        this._scrollResetTimeoutId = 0;
        this._scrollAccum = 0;
        this._lastScrollSwapUs = 0;
        this._activeToneClass = null;
        this._activeTodClass = null;
        this._hudTone = 'sky';
        this._hudLevel = 0;
        this._lastMonitorActionUs = 0;
        this._waveformLevels = new Array(WAVEFORM_BAR_COLORS.length).fill(0);
        this._mediaState = {
            available: false,
            isPlaying: false,
            title: '',
            artist: '',
            appName: '',
            appIcon: Gio.ThemedIcon.new_from_names(['audio-x-generic-symbolic']),
            lengthUs: 0,
            positionUs: 0,
            canGoNext: false,
            canGoPrevious: false,
            canPlayPause: false,
            canSeek: false,
        };

        this._hideDateMenu();
        this._hideNativeBanners();
        this._overrideOsdWindowManager();
        this._buildPill();

        Main.layoutManager.addChrome(this._pill, {
            affectsStruts: false,
            trackFullscreen: true,
        });

        this._clock = new GnomeDesktop.WallClock();
        this._connect(this._clock, 'notify::clock', () => this._updateClock());
        this._connect(this._clock, 'notify::timezone', () => this._updateClock());
        this._updateClock();

        this._waveformMonitor = new AudioWaveformMonitor(levels => {
            this._waveformLevels = levels;
            this._waveformArea?.queue_repaint();
        });

        this._media = new MediaController(state => this._onMediaChanged(state));

        this._hub = new UtilitiesHub({
            extensionPath: this.path,
            mediaController: this._media,
            getBatteryState: () => ({
                isCharging: this._isCharging,
                percentage: this._batteryPercentage,
            }),
            getTimeOfDayMeta: hour => timeOfDayMeta(hour),
            onRequestClose: () => this._setHubOpen(false),
        });
        this._pill.add_child(this._hub.actor);
        this._updateClock();

        this._monitors = new SystemMonitors({
            extensionPath: this.path,
            onBatteryChange: state => this._updateBattery(state),
            onAction: payload => {
                this._lastMonitorActionUs = GLib.get_monotonic_time();
                this._showHud(payload);
            },
        });

        this._connect(this._pill, 'notify::hover', () => this._onHoverChanged());
        this._connect(this._pill, 'scroll-event', (_actor, event) => this._onScrollEvent(event));
        this._connect(this._pill, 'button-press-event', (_actor, event) => this._onPillClick(event));
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._applyPillGeometry(this._currentVisualMode(), false);
        });

        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._connect(themeContext, 'notify::scale-factor', () => {
            this._applyPillGeometry(this._currentVisualMode(), false);
            this._batteryRing?.queue_repaint();
            this._hudBar?.queue_repaint();
            this._waveformArea?.queue_repaint();
            this._trackBar?.queue_repaint();
        });

        this._initNotificationWatcher();
        this._applyPillGeometry('compact', false);
    }

    disable() {
        for (const key of [
            '_hudTimeoutId',
            '_hoverLeaveTimeoutId',
            '_mediaTickId',
            '_scrollResetTimeoutId',
            '_notifTimeoutId',
        ]) {
            if (this[key]) {
                GLib.Source.remove(this[key]);
                this[key] = 0;
            }
        }

        this._destroyNotificationWatcher();

        if (this._hub) {
            this._hub.destroy();
            this._hub = null;
        }

        if (this._waveformMonitor) {
            this._waveformMonitor.destroy();
            this._waveformMonitor = null;
        }

        if (this._media) {
            this._media.destroy();
            this._media = null;
        }

        if (this._monitors) {
            this._monitors.destroy();
            this._monitors = null;
        }

        for (const {obj, id} of this._signals ?? [])
            obj.disconnect(id);
        this._signals = [];

        this._restoreOsdWindowManager();
        this._restoreNativeBanners();
        this._restoreDateMenu();

        this._clock = null;
        this._settings = null;
        this._notifSettings = null;
        this._showDateInPill = false;
        this._activeNotification = null;
        this._activeNotifSource = null;
        this._seenNotifications = null;
        this._notifBox = null;
        this._notifIcon = null;
        this._notifTitleLabel = null;
        this._notifBodyLabel = null;
        this._isNotifShowing = false;
        this._idleLayer = null;
        this._clockIdleBox = null;
        this._mediaIdleBox = null;
        this._compactMediaIcon = null;
        this._waveformArea = null;
        this._clockLabel = null;
        this._batteryContainer = null;
        this._batteryRing = null;
        this._batteryIcon = null;
        this._expandedWrapper = null;
        this._expandedViewport = null;
        this._timePage = null;
        this._mediaPage = null;
        this._pageDots = null;
        this._dotTime = null;
        this._dotMedia = null;
        this._expandedTimeLabel = null;
        this._todIcon = null;
        this._dayLabel = null;
        this._dateLabel = null;
        this._expandedMediaIcon = null;
        this._mediaTitleLabel = null;
        this._mediaPosLabel = null;
        this._mediaDurLabel = null;
        this._trackBar = null;
        this._prevBtn = null;
        this._playPauseBtn = null;
        this._playPauseIcon = null;
        this._nextBtn = null;
        this._hudBox = null;
        this._hudIcon = null;
        this._hudBar = null;
        this._hudLabel = null;
        this._activeToneClass = null;
        this._activeTodClass = null;
        this._batteryPercentage = 0;
        this._isCharging = false;
        this._isExpanded = false;
        this._isHubOpen = false;

        if (this._pill) {
            this._pill.remove_all_transitions();
            Main.layoutManager.removeChrome(this._pill);
            this._pill.destroy();
            this._pill = null;
        }
    }

    _connect(obj, signal, callback) {
        const id = obj.connect(signal, callback);
        this._signals.push({obj, id});
    }

    _buildPill() {
        this._pill = new St.Widget({
            name: 'pilly-notch',
            style_class: 'pilly-notch',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            can_focus: false,
            track_hover: true,
        });

        this._buildIdleLayer();
        this._buildNotifLayer();
        this._buildExpandedLayer();
        this._buildHudLayer();

        this._pill.add_child(this._idleLayer);
        this._pill.add_child(this._notifBox);
        this._pill.add_child(this._expandedWrapper);
        this._pill.add_child(this._hudBox);
    }

    _buildNotifLayer() {
        this._notifBox = new St.BoxLayout({
            style_class: 'pilly-notif-compact',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
            visible: false,
        });

        this._notifIcon = new St.Icon({
            style_class: 'pilly-notif-compact-icon',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._notifBox.add_child(this._notifIcon);

        const textStack = new St.BoxLayout({
            style_class: 'pilly-notif-compact-text',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._notifTitleLabel = new St.Label({
            style_class: 'pilly-notif-compact-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._notifTitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textStack.add_child(this._notifTitleLabel);

        this._notifBodyLabel = new St.Label({
            style_class: 'pilly-notif-compact-body',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._notifBodyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textStack.add_child(this._notifBodyLabel);

        this._notifBox.add_child(textStack);
    }

    _buildIdleLayer() {
        this._idleLayer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            clip_to_allocation: true,
        });

        // Default compact idle: 24h clock (and left battery ring while charging)
        this._clockIdleBox = new St.BoxLayout({
            style_class: 'pilly-idle',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._batteryContainer = new St.Widget({
            style_class: 'pilly-battery',
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: false,
            y_expand: false,
            visible: false,
        });

        this._batteryRing = new St.DrawingArea({
            style_class: 'pilly-battery-ring',
            x_expand: true,
            y_expand: true,
        });
        this._connect(this._batteryRing, 'repaint', area => this._drawBatteryRing(area));

        this._batteryIcon = new St.Icon({
            style_class: 'pilly-battery-icon',
            icon_name: 'battery-good-charging-symbolic',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._batteryContainer.add_child(this._batteryRing);
        this._batteryContainer.add_child(this._batteryIcon);
        this._clockIdleBox.add_child(this._batteryContainer);

        this._clockLabel = new St.Label({
            style_class: 'pilly-clock',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._clockLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._clockIdleBox.add_child(this._clockLabel);

        // Compact media idle: app icon on left, reactive audio waveform on right
        this._mediaIdleBox = new St.BoxLayout({
            style_class: 'pilly-compact-media',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._compactMediaIcon = new St.Icon({
            style_class: 'pilly-compact-media-icon',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaIdleBox.add_child(this._compactMediaIcon);

        const mediaSpacer = new St.Widget({x_expand: true});
        this._mediaIdleBox.add_child(mediaSpacer);

        this._waveformArea = new St.DrawingArea({
            style_class: 'pilly-waveform',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._waveformArea, 'repaint', area => this._drawWaveform(area));
        this._mediaIdleBox.add_child(this._waveformArea);

        this._idleLayer.add_child(this._clockIdleBox);
        this._idleLayer.add_child(this._mediaIdleBox);
    }

    _buildExpandedLayer() {
        this._expandedWrapper = new St.BoxLayout({
            style_class: 'pilly-expanded-wrapper',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        // Viewport clips sliding pages horizontally without ever clipping the pill's rounded background/shadow
        this._expandedViewport = new St.Widget({
            style_class: 'pilly-expanded-viewport',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            clip_to_allocation: true,
        });

        // --- Page 1: Time & Date ---
        this._timePage = new St.BoxLayout({
            style_class: 'pilly-expanded-content',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._expandedTimeLabel = new St.Label({
            style_class: 'pilly-expanded-time',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._expandedTimeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._timePage.add_child(this._expandedTimeLabel);

        this._todIcon = new St.Icon({
            style_class: 'pilly-tod-icon',
            x_expand: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timePage.add_child(this._todIcon);

        const dateStack = new St.BoxLayout({
            style_class: 'pilly-expanded-date-stack',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._dayLabel = new St.Label({
            style_class: 'pilly-expanded-day',
            x_align: Clutter.ActorAlign.END,
        });
        this._dayLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        dateStack.add_child(this._dayLabel);

        this._dateLabel = new St.Label({
            style_class: 'pilly-expanded-date',
            x_align: Clutter.ActorAlign.END,
        });
        this._dateLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        dateStack.add_child(this._dateLabel);

        this._timePage.add_child(dateStack);

        // --- Page 2: Media Player ---
        this._mediaPage = new St.BoxLayout({
            style_class: 'pilly-media-page',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        const mediaHeader = new St.BoxLayout({
            style_class: 'pilly-media-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._expandedMediaIcon = new St.Icon({
            style_class: 'pilly-media-app-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        mediaHeader.add_child(this._expandedMediaIcon);

        this._mediaTitleLabel = new St.Label({
            style_class: 'pilly-media-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaTitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        mediaHeader.add_child(this._mediaTitleLabel);

        this._mediaPage.add_child(mediaHeader);

        const trackRow = new St.BoxLayout({
            style_class: 'pilly-media-track-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._mediaPosLabel = new St.Label({
            style_class: 'pilly-media-time',
            y_align: Clutter.ActorAlign.CENTER,
            text: '0:00',
        });
        this._mediaPosLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        trackRow.add_child(this._mediaPosLabel);

        this._trackBar = new St.DrawingArea({
            style_class: 'pilly-media-track-bar',
            reactive: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._trackBar, 'repaint', area => this._drawTrackBar(area));
        this._connect(this._trackBar, 'button-press-event', (actor, event) => {
            if (!this._mediaState?.canSeek || !this._mediaState?.lengthUs)
                return Clutter.EVENT_PROPAGATE;
            const [stageX, stageY] = event.get_coords();
            const [ok, localX] = actor.transform_stage_point(stageX, stageY);
            if (!ok || actor.width <= 0)
                return Clutter.EVENT_STOP;
            const fraction = Math.max(0, Math.min(1, localX / actor.width));
            this._media?.seekToFraction(fraction);
            this._updateMediaProgressUi();
            return Clutter.EVENT_STOP;
        });
        trackRow.add_child(this._trackBar);

        this._mediaDurLabel = new St.Label({
            style_class: 'pilly-media-time',
            y_align: Clutter.ActorAlign.CENTER,
            text: '0:00',
        });
        this._mediaDurLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        trackRow.add_child(this._mediaDurLabel);

        this._mediaPage.add_child(trackRow);

        const controlsRow = new St.BoxLayout({
            style_class: 'pilly-media-controls',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._prevBtn = new St.Button({
            style_class: 'pilly-media-btn',
            child: new St.Icon({
                style_class: 'pilly-media-btn-icon',
                icon_name: 'media-skip-backward-symbolic',
            }),
            can_focus: false,
        });
        this._connect(this._prevBtn, 'clicked', () => this._media?.previous());
        controlsRow.add_child(this._prevBtn);

        this._playPauseIcon = new St.Icon({
            style_class: 'pilly-media-btn-icon pilly-media-play-icon',
            icon_name: 'media-playback-pause-symbolic',
        });
        this._playPauseBtn = new St.Button({
            style_class: 'pilly-media-btn pilly-media-btn-primary',
            child: this._playPauseIcon,
            can_focus: false,
        });
        this._connect(this._playPauseBtn, 'clicked', () => this._media?.playPause());
        controlsRow.add_child(this._playPauseBtn);

        this._nextBtn = new St.Button({
            style_class: 'pilly-media-btn',
            child: new St.Icon({
                style_class: 'pilly-media-btn-icon',
                icon_name: 'media-skip-forward-symbolic',
            }),
            can_focus: false,
        });
        this._connect(this._nextBtn, 'clicked', () => this._media?.next());
        controlsRow.add_child(this._nextBtn);

        this._mediaPage.add_child(controlsRow);

        this._expandedViewport.add_child(this._timePage);
        this._expandedViewport.add_child(this._mediaPage);
        this._expandedWrapper.add_child(this._expandedViewport);

        // Subtle page indicator dots (shown only when both expanded views exist)
        this._pageDots = new St.BoxLayout({
            style_class: 'pilly-page-dots',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            visible: false,
        });
        this._dotTime = new St.Widget({style_class: 'pilly-page-dot'});
        this._dotMedia = new St.Widget({style_class: 'pilly-page-dot'});
        this._pageDots.add_child(this._dotTime);
        this._pageDots.add_child(this._dotMedia);
        this._expandedWrapper.add_child(this._pageDots);
    }

    _buildHudLayer() {
        this._hudBox = new St.BoxLayout({
            style_class: 'pilly-hud',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
            visible: false,
        });

        this._hudIcon = new St.Icon({
            style_class: 'pilly-hud-icon',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hudBox.add_child(this._hudIcon);

        this._hudBar = new St.DrawingArea({
            style_class: 'pilly-hud-bar',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._connect(this._hudBar, 'repaint', area => this._drawHudBar(area));
        this._hudBox.add_child(this._hudBar);

        this._hudLabel = new St.Label({
            style_class: 'pilly-hud-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hudLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._hudBox.add_child(this._hudLabel);
    }

    // --- Media State & Waveform ---

    _onMediaChanged(state) {
        if (!this._pill)
            return;

        this._mediaState = state;

        if (this._compactMediaIcon)
            this._compactMediaIcon.gicon = state.appIcon;
        if (this._expandedMediaIcon)
            this._expandedMediaIcon.gicon = state.appIcon;
        if (this._mediaTitleLabel)
            this._mediaTitleLabel.text = state.title || state.appName || 'Media';
        if (this._playPauseIcon) {
            this._playPauseIcon.icon_name = state.isPlaying
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
        }
        if (this._prevBtn)
            this._prevBtn.reactive = state.canGoPrevious || state.available;
        if (this._nextBtn)
            this._nextBtn.reactive = state.canGoNext || state.available;

        this._updateCompactIdleMode();
        this._updateMediaProgressUi();
        this._updatePageDots();
        this._syncMediaTick();
        this._syncWaveformCapture();
        this._hub?.updateMedia(state);

        if (this._isExpanded && !this._isHubOpen && this._activeExpandedPage === 'media' && !state.available)
            this._switchExpandedPage('time', -1, true);
    }

    _updateCompactIdleMode() {
        if (!this._clockIdleBox || !this._mediaIdleBox)
            return;

        const showMedia = Boolean(this._mediaState?.isPlaying);
        this._mediaIdleBox.visible = showMedia;
        this._clockIdleBox.visible = !showMedia;
    }

    _syncWaveformCapture() {
        if (!this._waveformMonitor)
            return;

        const shouldCapture = Boolean(
            this._mediaState?.isPlaying &&
            !this._isExpanded &&
            !this._isHubOpen &&
            !this._isNotifShowing &&
            !this._hudBox?.visible
        );

        if (shouldCapture)
            this._waveformMonitor.start();
        else
            this._waveformMonitor.stop();
    }

    _syncMediaTick() {
        const shouldTick = Boolean(
            this._isExpanded &&
            !this._isHubOpen &&
            this._activeExpandedPage === 'media' &&
            this._mediaState?.isPlaying
        );

        if (shouldTick && !this._mediaTickId) {
            this._mediaTickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                if (!this._isExpanded || this._activeExpandedPage !== 'media' || !this._mediaState?.isPlaying) {
                    this._mediaTickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._updateMediaProgressUi();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!shouldTick && this._mediaTickId) {
            GLib.Source.remove(this._mediaTickId);
            this._mediaTickId = 0;
        }
    }

    _updateMediaProgressUi() {
        if (!this._mediaPosLabel || !this._mediaDurLabel || !this._trackBar)
            return;

        const state = this._media?.getState() ?? this._mediaState;
        this._mediaState = state;

        const hasLength = state.lengthUs > 0;
        this._mediaPosLabel.visible = hasLength;
        this._mediaDurLabel.visible = hasLength;
        if (hasLength) {
            this._mediaPosLabel.text = formatDuration(state.positionUs);
            this._mediaDurLabel.text = formatDuration(state.lengthUs);
        }

        this._trackBar.queue_repaint();
    }

    _drawWaveform(area) {
        const cr = area.get_context();
        if (!cr)
            return;

        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) {
            cr.$dispose();
            return;
        }

        const count = WAVEFORM_BAR_COLORS.length;
        const gap = Math.max(2, Math.round(width * 0.08));
        const barWidth = Math.max(2, (width - gap * (count - 1)) / count);
        const minH = Math.max(barWidth, height * 0.18);
        const maxH = height * 0.92;
        const midY = height / 2;

        for (let i = 0; i < count; i++) {
            const level = Math.max(0, Math.min(1, this._waveformLevels[i] ?? 0));
            const h = minH + (maxH - minH) * level;
            const x = i * (barWidth + gap);
            const y = midY - h / 2;
            const r = barWidth / 2;

            const [red, green, blue] = WAVEFORM_BAR_COLORS[i];
            cr.setSourceRGBA(red, green, blue, 0.95);

            cr.newSubPath();
            cr.arc(x + r, y + r, r, Math.PI, 2 * Math.PI);
            cr.arc(x + r, y + h - r, r, 0, Math.PI);
            cr.closePath();
            cr.fill();
        }

        cr.$dispose();
    }

    _drawTrackBar(area) {
        const cr = area.get_context();
        if (!cr)
            return;

        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) {
            cr.$dispose();
            return;
        }

        const barHeight = Math.max(3, Math.round(height * 0.34));
        const y = (height - barHeight) / 2;
        const radius = barHeight / 2;
        const state = this._mediaState;
        const hasLength = state && state.lengthUs > 0;
        const fraction = hasLength
            ? Math.max(0, Math.min(1, state.positionUs / state.lengthUs))
            : (state?.isPlaying ? 1 : 0);

        const drawCapsule = (x, w) => {
            const clampedW = Math.max(barHeight, Math.min(width, w));
            const rr = Math.min(radius, clampedW / 2);
            cr.newSubPath();
            cr.arc(x + clampedW - rr, y + rr, rr, -Math.PI / 2, Math.PI / 2);
            cr.arc(x + rr, y + rr, rr, Math.PI / 2, (3 * Math.PI) / 2);
            cr.closePath();
            cr.fill();
        };

        // Track background
        cr.setSourceRGBA(1, 1, 1, 0.20);
        drawCapsule(0, width);

        // Filled progress
        if (fraction > 0) {
            cr.setSourceRGBA(1, 1, 1, hasLength ? 0.95 : 0.45);
            drawCapsule(0, width * fraction);
        }

        // Subtle thumb indicator for seekable tracks with known length
        if (hasLength) {
            const thumbR = Math.max(barHeight * 0.72, 3.5);
            const thumbX = Math.max(thumbR, Math.min(width - thumbR, width * fraction));
            cr.setSourceRGBA(1, 1, 1, 1.0);
            cr.arc(thumbX, height / 2, thumbR, 0, 2 * Math.PI);
            cr.fill();
        }

        cr.$dispose();
    }

    // --- Hover & Expanded Horizontal Carousel ---

    _availablePages() {
        return this._mediaState?.available ? ['time', 'media'] : ['time'];
    }

    _pageActor(pageName) {
        return pageName === 'media' ? this._mediaPage : this._timePage;
    }

    _updatePageDots() {
        if (!this._pageDots || !this._dotTime || !this._dotMedia)
            return;

        const hasMultiple = this._availablePages().length > 1;
        this._pageDots.visible = hasMultiple;

        if (this._activeExpandedPage === 'media') {
            this._dotTime.remove_style_class_name('pilly-page-dot-active');
            this._dotMedia.add_style_class_name('pilly-page-dot-active');
        } else {
            this._dotMedia.remove_style_class_name('pilly-page-dot-active');
            this._dotTime.add_style_class_name('pilly-page-dot-active');
        }
    }

    _showExpandedPageImmediate(pageName) {
        this._activeExpandedPage = pageName;
        for (const name of ['time', 'media']) {
            const actor = this._pageActor(name);
            if (!actor)
                continue;
            actor.remove_all_transitions();
            actor.translation_x = 0;
            actor.opacity = 255;
            actor.visible = name === pageName;
        }
        this._updatePageDots();
        if (pageName === 'media') {
            this._media?.refreshActivePosition();
            this._updateMediaProgressUi();
        } else {
            this._updateClock();
        }
        this._syncMediaTick();
    }

    _switchExpandedPage(targetPage, direction, animate) {
        if (targetPage === this._activeExpandedPage)
            return;

        const oldActor = this._pageActor(this._activeExpandedPage);
        const newActor = this._pageActor(targetPage);
        if (!oldActor || !newActor)
            return;

        this._activeExpandedPage = targetPage;
        this._updatePageDots();

        if (targetPage === 'media') {
            this._media?.refreshActivePosition();
            this._updateMediaProgressUi();
        } else {
            this._updateClock();
        }
        this._syncMediaTick();

        if (!animate) {
            this._showExpandedPageImmediate(targetPage);
            return;
        }

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const slideDist = Math.round(
            (this._expandedViewport.width > 0 ? this._expandedViewport.width : EXPANDED_WIDTH_PX * scaleFactor) * 0.45
        );

        oldActor.remove_all_transitions();
        newActor.remove_all_transitions();

        newActor.translation_x = direction * slideDist;
        newActor.opacity = 0;
        newActor.visible = true;

        oldActor.ease({
            translation_x: -direction * slideDist,
            opacity: 0,
            duration: PAGE_SLIDE_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                oldActor.visible = false;
                oldActor.translation_x = 0;
                oldActor.opacity = 255;
            },
        });

        newActor.ease({
            translation_x: 0,
            opacity: 255,
            duration: PAGE_SLIDE_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _currentVisualMode() {
        if (this._isHubOpen)
            return 'hub';
        if (this._isExpanded)
            return 'expanded';
        if (this._isNotifShowing)
            return 'notif';
        return 'compact';
    }

    _onPillClick(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        // Clicking a compact notification opens/activates it and dismisses the pill view.
        if (this._isNotifShowing) {
            const notif = this._activeNotification;
            const source = this._activeNotifSource;
            this._hideCompactNotification();
            try {
                if (typeof notif?.activate === 'function')
                    notif.activate();
                else
                    source?.open?.();
            } catch {
                // Ignore already-disposed notifications
            }
            return Clutter.EVENT_STOP;
        }

        // Clicking the hover-expanded pill when NOT on the audio control view opens the utilities grid.
        if (this._isExpanded && !this._isHubOpen && this._activeExpandedPage !== 'media') {
            this._setHubOpen(true);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _setHubOpen(open) {
        if (!this._pill || !this._hub)
            return;
        if (this._isHubOpen === open)
            return;

        if (this._hoverLeaveTimeoutId) {
            GLib.Source.remove(this._hoverLeaveTimeoutId);
            this._hoverLeaveTimeoutId = 0;
        }

        this._isHubOpen = open;

        if (open) {
            this._isExpanded = false;
            this._pill.remove_style_class_name('pilly-expanded');
            this._pill.add_style_class_name('pilly-hub-open');
            this._idleLayer.visible = false;
            this._hudBox.visible = false;
            this._expandedWrapper.remove_all_transitions();
            this._expandedWrapper.visible = false;

            this._hub.open(this._pill);
            this._hub.actor.opacity = 0;
            this._hub.actor.visible = true;
            this._applyPillGeometry('hub', true);
            this._hub.actor.ease({
                opacity: 255,
                duration: EXPAND_ANIMATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._pill.remove_style_class_name('pilly-hub-open');
            this._hub.close();
            this._hub.actor.remove_all_transitions();
            this._hub.actor.visible = false;
            this._updateCompactIdleMode();
            if (!this._hudBox?.visible)
                this._idleLayer.visible = true;
            this._applyPillGeometry('compact', true);
        }

        this._syncMediaTick();
        this._syncWaveformCapture();
    }

    _onScrollEvent(event) {
        if (!this._isExpanded || this._isHubOpen)
            return Clutter.EVENT_PROPAGATE;

        const pages = this._availablePages();
        if (pages.length < 2)
            return Clutter.EVENT_STOP;

        const nowUs = GLib.get_monotonic_time();
        const dir = event.get_scroll_direction();

        let step = 0;
        if (dir === Clutter.ScrollDirection.RIGHT || dir === Clutter.ScrollDirection.DOWN) {
            step = 1;
        } else if (dir === Clutter.ScrollDirection.LEFT || dir === Clutter.ScrollDirection.UP) {
            step = -1;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            if (dx === 0 && dy === 0) {
                this._scrollAccum = 0;
                return Clutter.EVENT_STOP;
            }

            if (nowUs - this._lastScrollSwapUs < SCROLL_COOLDOWN_US)
                return Clutter.EVENT_STOP;

            const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
            this._scrollAccum += delta;

            if (this._scrollResetTimeoutId)
                GLib.Source.remove(this._scrollResetTimeoutId);
            this._scrollResetTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                SCROLL_RESET_IDLE_MS,
                () => {
                    this._scrollResetTimeoutId = 0;
                    this._scrollAccum = 0;
                    return GLib.SOURCE_REMOVE;
                }
            );

            if (Math.abs(this._scrollAccum) >= SMOOTH_SCROLL_THRESHOLD) {
                step = this._scrollAccum > 0 ? 1 : -1;
                this._scrollAccum = 0;
            }
        }

        if (step !== 0 && nowUs - this._lastScrollSwapUs >= SCROLL_COOLDOWN_US) {
            this._lastScrollSwapUs = nowUs;
            const idx = pages.indexOf(this._activeExpandedPage);
            const nextIdx = (idx + step + pages.length) % pages.length;
            this._switchExpandedPage(pages[nextIdx], step, true);
        }

        return Clutter.EVENT_STOP;
    }

    _onHoverChanged() {
        if (!this._pill || this._isHubOpen)
            return;

        if (this._hoverLeaveTimeoutId) {
            GLib.Source.remove(this._hoverLeaveTimeoutId);
            this._hoverLeaveTimeoutId = 0;
        }

        if (this._isNotifShowing) {
            if (this._pill.hover) {
                if (this._notifTimeoutId) {
                    GLib.Source.remove(this._notifTimeoutId);
                    this._notifTimeoutId = 0;
                }
            } else {
                this._scheduleNotifHide(NOTIF_LEAVE_HIDE_MS);
            }
            return;
        }

        if (this._pill.hover) {
            if (this._hudBox?.visible)
                return;
            this._setExpanded(true);
        } else {
            this._hoverLeaveTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                HOVER_LEAVE_DELAY_MS,
                () => {
                    this._hoverLeaveTimeoutId = 0;
                    if (this._pill && !this._pill.hover)
                        this._setExpanded(false);
                    return GLib.SOURCE_REMOVE;
                }
            );
        }
    }

    _setExpanded(expanded) {
        if (!this._pill || !this._idleLayer || !this._expandedWrapper)
            return;
        if (this._isExpanded === expanded)
            return;

        this._isExpanded = expanded;
        this._scrollAccum = 0;

        if (expanded) {
            const initialPage = this._mediaState?.isPlaying ? 'media' : 'time';
            this._showExpandedPageImmediate(initialPage);
            this._pill.add_style_class_name('pilly-expanded');
            this._idleLayer.visible = false;
            this._expandedWrapper.opacity = 0;
            this._expandedWrapper.visible = true;
            this._applyPillGeometry('expanded', true);
            this._expandedWrapper.ease({
                opacity: 255,
                duration: EXPAND_ANIMATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._pill.remove_style_class_name('pilly-expanded');
            this._expandedWrapper.remove_all_transitions();
            this._expandedWrapper.visible = false;
            this._updateCompactIdleMode();
            if (!this._hudBox?.visible)
                this._idleLayer.visible = true;
            this._applyPillGeometry('compact', true);
        }

        this._syncMediaTick();
        this._syncWaveformCapture();
    }

    // --- Compact Action HUD ---

    _showHud({icon, label, tone = 'sky', level = null}) {
        if (!this._pill || !this._hudBox || !this._idleLayer || this._isHubOpen)
            return;

        if (this._hudTimeoutId) {
            GLib.Source.remove(this._hudTimeoutId);
            this._hudTimeoutId = 0;
        }

        if (this._isExpanded)
            this._setExpanded(false);

        if (this._isNotifShowing)
            this._hideCompactNotification(false);

        if (this._activeToneClass)
            this._pill.remove_style_class_name(this._activeToneClass);

        const toneKey = TONE_RGB[tone] ? tone : 'sky';
        this._hudTone = toneKey;
        this._activeToneClass = `pilly-tone-${toneKey}`;
        this._pill.add_style_class_name(this._activeToneClass);

        this._hudIcon.gicon = icon;
        this._hudLabel.text = label;

        const hasLevel = typeof level === 'number' && !Number.isNaN(level);
        if (hasLevel) {
            this._hudLevel = Math.max(0, Math.min(1, level));
            this._hudBar.visible = true;
            this._hudBox.x_align = Clutter.ActorAlign.FILL;
            this._hudLabel.add_style_class_name('pilly-hud-pct');
            this._hudBar.queue_repaint();
        } else {
            this._hudBar.visible = false;
            this._hudBox.x_align = Clutter.ActorAlign.CENTER;
            this._hudLabel.remove_style_class_name('pilly-hud-pct');
        }

        this._idleLayer.visible = false;
        this._expandedWrapper.visible = false;
        this._hudBox.visible = true;
        this._syncWaveformCapture();

        this._hudTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HUD_DURATION_MS, () => {
            this._hudTimeoutId = 0;
            this._hideHud();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideHud() {
        if (!this._pill || !this._hudBox || !this._idleLayer)
            return;

        this._hudBox.visible = false;

        if (this._activeToneClass) {
            this._pill.remove_style_class_name(this._activeToneClass);
            this._activeToneClass = null;
        }

        if (this._pill.hover) {
            this._setExpanded(true);
        } else {
            this._updateCompactIdleMode();
            this._idleLayer.visible = true;
            this._syncWaveformCapture();
        }
    }

    _drawHudBar(area) {
        const cr = area.get_context();
        if (!cr)
            return;

        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) {
            cr.$dispose();
            return;
        }

        const barHeight = Math.max(3, Math.round(height * 0.45));
        const y = (height - barHeight) / 2;
        const radius = barHeight / 2;
        const [r, g, b] = TONE_RGB[this._hudTone] ?? TONE_RGB.sky;

        const drawCapsule = (x, w) => {
            const clampedW = Math.max(barHeight, Math.min(width, w));
            const rr = Math.min(radius, clampedW / 2);
            cr.newSubPath();
            cr.arc(x + clampedW - rr, y + rr, rr, -Math.PI / 2, Math.PI / 2);
            cr.arc(x + rr, y + rr, rr, Math.PI / 2, (3 * Math.PI) / 2);
            cr.closePath();
            cr.fill();
        };

        cr.setSourceRGBA(r, g, b, 0.24);
        drawCapsule(0, width);

        if (this._hudLevel > 0) {
            cr.setSourceRGBA(r, g, b, 1.0);
            drawCapsule(0, width * this._hudLevel);
        }

        cr.$dispose();
    }

    // --- Battery Ring ---

    _updateBattery({isCharging, percentage, iconName}) {
        if (!this._clockIdleBox || !this._batteryContainer || !this._clockLabel)
            return;

        this._isCharging = isCharging;
        this._batteryPercentage = percentage;

        if (isCharging) {
            this._batteryIcon.icon_name = iconName;
            this._batteryContainer.visible = true;
            this._clockLabel.x_align = Clutter.ActorAlign.END;
            this._clockIdleBox.add_style_class_name('pilly-charging');
            this._batteryRing.queue_repaint();
        } else {
            this._batteryContainer.visible = false;
            this._clockLabel.x_align = Clutter.ActorAlign.CENTER;
            this._clockIdleBox.remove_style_class_name('pilly-charging');
        }

        this._hub?.updateBattery();
    }

    _drawBatteryRing(area) {
        const cr = area.get_context();
        if (!cr)
            return;

        const [width, height] = area.get_surface_size();
        const size = Math.min(width, height);
        if (size <= 0) {
            cr.$dispose();
            return;
        }

        const cx = width / 2;
        const cy = height / 2;
        const strokeWidth = Math.max(1.5, size * 0.09);
        const radius = size / 2 - strokeWidth / 2 - 0.5;
        const fraction = Math.max(0, Math.min(1, this._batteryPercentage / 100));

        cr.setLineWidth(strokeWidth);
        cr.setLineCap(Cairo.LineCap.ROUND);

        cr.setSourceRGBA(0.204, 0.780, 0.349, 0.22);
        cr.arc(cx, cy, radius, 0, 2 * Math.PI);
        cr.stroke();

        if (fraction > 0) {
            const startAngle = -Math.PI / 2;
            const endAngle = startAngle + 2 * Math.PI * fraction;
            cr.setSourceRGBA(0.204, 0.780, 0.349, 1.0);
            cr.arc(cx, cy, radius, startAngle, endAngle);
            cr.stroke();
        }

        cr.$dispose();
    }

    // --- Compact Notifications ---

    _hideNativeBanners() {
        const bannerBin = Main.messageTray?._bannerBin;
        if (!bannerBin)
            return;

        this._bannerBin = bannerBin;
        this._bannerBinWasVisible = bannerBin.visible;
        bannerBin.hide();

        this._connect(bannerBin, 'notify::visible', () => {
            if (bannerBin.visible)
                bannerBin.hide();
        });
    }

    _restoreNativeBanners() {
        if (!this._bannerBin)
            return;
        if (this._bannerBinWasVisible)
            this._bannerBin.show();
        this._bannerBin = null;
        this._bannerBinWasVisible = null;
    }

    _initNotificationWatcher() {
        if (!Main.messageTray)
            return;

        // Mark existing notifications as seen so nothing pops up on extension enable
        for (const source of Main.messageTray.getSources?.() ?? []) {
            for (const notif of source?.notifications ?? []) {
                if (notif)
                    this._seenNotifications.add(notif);
            }
            this._watchNotifSource(source, false);
        }

        this._connect(Main.messageTray, 'source-added', (_tray, source) => {
            this._watchNotifSource(source, true);
        });
        this._connect(Main.messageTray, 'source-removed', (_tray, source) => {
            this._unwatchNotifSource(source);
        });
    }

    _destroyNotificationWatcher() {
        if (!this._notifSources)
            return;
        for (const [source, ids] of this._notifSources.entries()) {
            try {
                if (ids.notifAddedId)
                    source.disconnect(ids.notifAddedId);
                if (ids.destroyId)
                    source.disconnect(ids.destroyId);
            } catch {
                // Source may already be disposed
            }
        }
        this._notifSources.clear();
    }

    _watchNotifSource(source, checkExisting) {
        if (!source || !this._notifSources || this._notifSources.has(source))
            return;

        const notifAddedId = source.connect('notification-added', (_src, notification) => {
            this._onIncomingNotification(source, notification);
        });
        const destroyId = source.connect('destroy', () => {
            this._unwatchNotifSource(source);
        });
        this._notifSources.set(source, {notifAddedId, destroyId});

        if (checkExisting) {
            for (const notif of source.notifications ?? []) {
                if (notif && !this._seenNotifications?.has(notif) && !notif.acknowledged)
                    this._onIncomingNotification(source, notif);
            }
        }
    }

    _unwatchNotifSource(source) {
        const ids = this._notifSources?.get(source);
        if (!ids)
            return;
        this._notifSources.delete(source);
        try {
            if (ids.notifAddedId)
                source.disconnect(ids.notifAddedId);
            if (ids.destroyId)
                source.disconnect(ids.destroyId);
        } catch {
            // Source already disposed
        }
    }

    _onIncomingNotification(source, notification) {
        if (!notification || !this._pill || this._seenNotifications?.has(notification))
            return;
        this._seenNotifications?.add(notification);

        this._hub?.refreshNotifications();

        if (this._isHubOpen)
            return;

        // Respect Do Not Disturb unless urgency is CRITICAL
        const showBanners = this._notifSettings
            ? this._notifSettings.get_boolean('show-banners')
            : true;
        if (!showBanners && notification.urgency !== MessageTray.Urgency.CRITICAL)
            return;

        this._showCompactNotification(source, notification);
    }

    _showCompactNotification(source, notification) {
        if (!this._pill || !this._notifBox)
            return;

        if (this._notifTimeoutId) {
            GLib.Source.remove(this._notifTimeoutId);
            this._notifTimeoutId = 0;
        }
        if (this._hudTimeoutId) {
            GLib.Source.remove(this._hudTimeoutId);
            this._hudTimeoutId = 0;
        }
        if (this._activeToneClass) {
            this._pill.remove_style_class_name(this._activeToneClass);
            this._activeToneClass = null;
        }
        if (this._isExpanded) {
            this._isExpanded = false;
            this._pill.remove_style_class_name('pilly-expanded');
            this._expandedWrapper.remove_all_transitions();
            this._expandedWrapper.visible = false;
        }

        this._activeNotification = notification;
        this._activeNotifSource = source;
        this._isNotifShowing = true;

        this._notifIcon.gicon = resolveNotificationIcon(source, notification);

        const titleText = (notification.title || source?.title || 'Notification').trim();
        const bodyText = (notification.body || '').replace(/\s+/g, ' ').trim();
        this._notifTitleLabel.text = titleText;
        this._notifBodyLabel.text = bodyText;
        this._notifBodyLabel.visible = bodyText.length > 0;

        this._idleLayer.visible = false;
        this._hudBox.visible = false;
        this._pill.add_style_class_name('pilly-notif-open');

        this._notifBox.remove_all_transitions();
        this._notifBox.opacity = 0;
        this._notifBox.visible = true;

        this._applyPillGeometry('notif', true);
        this._notifBox.ease({
            opacity: 255,
            duration: EXPAND_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        this._syncWaveformCapture();
        this._syncMediaTick();
        this._scheduleNotifHide(NOTIF_DURATION_MS);
    }

    _scheduleNotifHide(delayMs) {
        if (this._notifTimeoutId) {
            GLib.Source.remove(this._notifTimeoutId);
            this._notifTimeoutId = 0;
        }
        this._notifTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._notifTimeoutId = 0;
            this._hideCompactNotification(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideCompactNotification(animateToCompact = true) {
        if (this._notifTimeoutId) {
            GLib.Source.remove(this._notifTimeoutId);
            this._notifTimeoutId = 0;
        }

        this._isNotifShowing = false;
        this._activeNotification = null;
        this._activeNotifSource = null;

        if (!this._pill || !this._notifBox)
            return;

        this._pill.remove_style_class_name('pilly-notif-open');
        this._notifBox.remove_all_transitions();
        this._notifBox.visible = false;

        if (animateToCompact && !this._isHubOpen && !this._hudBox?.visible) {
            this._updateCompactIdleMode();
            this._idleLayer.visible = true;
            this._applyPillGeometry('compact', true);
            this._syncWaveformCapture();
        }
    }

    // --- Native OSD & DateMenu Overrides ---

    _overrideOsdWindowManager() {
        const manager = Main.osdWindowManager;
        if (!manager)
            return;

        this._savedOsdMethods = [];

        const proto = Object.getPrototypeOf(manager);
        const methodNames = new Set([
            ...Object.getOwnPropertyNames(manager),
            ...(proto ? Object.getOwnPropertyNames(proto) : []),
        ]);

        for (const name of methodNames) {
            if (!/^_?show/.test(name) || typeof manager[name] !== 'function')
                continue;

            const hadOwn = Object.prototype.hasOwnProperty.call(manager, name);
            const original = manager[name];
            this._savedOsdMethods.push({name, original, hadOwn});

            manager[name] = (...args) => {
                const {icon, level} = extractOsdCall(args);
                if (isSuppressedOsdIcon(icon)) {
                    this._handleSuppressedOsd(icon, level);
                    return;
                }
                return original.apply(manager, args);
            };
        }
    }

    _restoreOsdWindowManager() {
        const manager = Main.osdWindowManager;
        if (manager && this._savedOsdMethods) {
            for (const {name, original, hadOwn} of this._savedOsdMethods) {
                if (hadOwn)
                    manager[name] = original;
                else
                    delete manager[name];
            }
        }
        this._savedOsdMethods = null;
    }

    _handleSuppressedOsd(icon, level) {
        if (GLib.get_monotonic_time() - this._lastMonitorActionUs < MONITOR_DEDUP_WINDOW_US)
            return;

        if (typeof level !== 'number' || Number.isNaN(level))
            return;

        const gicon = typeof icon === 'string' ? Gio.Icon.new_for_string(icon) : icon;
        const candidates = iconCandidates(icon);
        if (candidates.some(name => name.includes('brightness') && !name.includes('keyboard'))) {
            const pct = Math.max(0, Math.min(100, Math.round(level * 100)));
            this._showHud({icon: gicon, label: `${pct}%`, tone: 'amber', level: pct / 100});
        } else if (
            candidates.some(name => name.includes('audio-volume-')) &&
            !candidates.some(name => name.includes('audio-volume-muted'))
        ) {
            const pct = Math.max(0, Math.round(level * 100));
            this._showHud({icon: gicon, label: `${pct}%`, tone: 'sky', level: Math.min(1, pct / 100)});
        }
    }

    _hideDateMenu() {
        const dateMenu = Main.panel?.statusArea?.dateMenu;
        if (!dateMenu)
            return;

        this._dateMenu = dateMenu;
        this._dateMenuWasVisible = dateMenu.visible;
        this._dateMenuContainerWasVisible = dateMenu.container?.visible ?? true;

        dateMenu.menu?.close(false);
        dateMenu.hide();
        dateMenu.container?.hide();

        this._connect(dateMenu, 'notify::visible', () => {
            if (dateMenu.visible)
                dateMenu.hide();
        });

        if (dateMenu.container) {
            this._connect(dateMenu.container, 'notify::visible', () => {
                if (dateMenu.container.visible)
                    dateMenu.container.hide();
            });
        }
    }

    _restoreDateMenu() {
        if (!this._dateMenu)
            return;

        if (this._dateMenuContainerWasVisible)
            this._dateMenu.container?.show();
        if (this._dateMenuWasVisible)
            this._dateMenu.show();

        this._dateMenu = null;
        this._dateMenuWasVisible = null;
        this._dateMenuContainerWasVisible = null;
    }

    // --- Clock & Geometry ---

    _updateClock() {
        const now = GLib.DateTime.new_now_local();
        const timeStr = now.format('%H:%M') ?? '';

        if (this._clockLabel) {
            if (this._showDateInPill) {
                const shortDate = now.format('%-d %b') ?? '';
                this._clockLabel.text = shortDate ? `${shortDate} · ${timeStr}` : timeStr;
            } else {
                this._clockLabel.text = timeStr;
            }
        }

        if (this._expandedTimeLabel)
            this._expandedTimeLabel.text = timeStr;

        if (this._dayLabel)
            this._dayLabel.text = now.format('%A') ?? '';

        if (this._dateLabel) {
            const day = now.get_day_of_month();
            const month = now.format('%B') ?? '';
            this._dateLabel.text = `${day}${ordinalSuffix(day)} of ${month}`;
        }

        if (this._todIcon) {
            const meta = timeOfDayMeta(now.get_hour());
            if (this._activeTodClass !== meta.styleClass) {
                if (this._activeTodClass)
                    this._todIcon.remove_style_class_name(this._activeTodClass);
                this._activeTodClass = meta.styleClass;
                this._todIcon.add_style_class_name(meta.styleClass);

                const file = Gio.File.new_for_path(`${this.path}/icons/${meta.filename}`);
                this._todIcon.gicon = file.query_exists(null)
                    ? new Gio.FileIcon({file})
                    : Gio.ThemedIcon.new_from_names(meta.fallback);
            }
        }

        this._hub?.updateClock();
    }

    _applyPillGeometry(mode, animate) {
        if (!this._pill)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        let logicalW = COMPACT_WIDTH_PX;
        let logicalH = COMPACT_HEIGHT_PX;
        if (mode === 'notif') {
            logicalW = Math.min(NOTIF_WIDTH_PX, Math.max(220, Math.floor(monitor.width / scaleFactor) - 32));
            logicalH = NOTIF_HEIGHT_PX;
        } else if (mode === 'expanded') {
            logicalW = EXPANDED_WIDTH_PX;
            logicalH = EXPANDED_HEIGHT_PX;
        } else if (mode === 'hub') {
            logicalW = Math.min(HUB_WIDTH_PX, Math.max(480, Math.floor(monitor.width / scaleFactor) - 32));
            logicalH = Math.min(HUB_HEIGHT_PX, Math.max(300, Math.floor(monitor.height / scaleFactor) - 64));
        }

        const targetWidth = Math.round(logicalW * scaleFactor);
        const targetHeight = Math.round(logicalH * scaleFactor);
        const gap = Math.round(TOP_GAP_PX * scaleFactor);

        const targetX = Math.round(monitor.x + (monitor.width - targetWidth) / 2);
        const targetY = Math.round(monitor.y + gap);

        this._pill.remove_all_transitions();

        if (animate) {
            this._pill.y = targetY;
            this._pill.ease({
                x: targetX,
                width: targetWidth,
                height: targetHeight,
                duration: EXPAND_ANIMATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._pill.set_size(targetWidth, targetHeight);
            this._pill.set_position(targetX, targetY);
        }
    }
}
