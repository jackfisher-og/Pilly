import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as GrabHelper from 'resource:///org/gnome/shell/ui/grabHelper.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'pilly']);
const NOTES_PATH = GLib.build_filenamev([DATA_DIR, 'notes.txt']);
const SHELF_PATH = GLib.build_filenamev([DATA_DIR, 'shelf.json']);

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAY_HEADERS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

function ensureDataDir() {
    GLib.mkdir_with_parents(DATA_DIR, 0o755);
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

function decodeBytes(bytes) {
    if (!bytes)
        return '';
    const data = bytes.get_data();
    if (!data || data.length === 0)
        return '';
    return new TextDecoder('utf-8').decode(data);
}

function lookupSettings(schemaId) {
    const source = Gio.SettingsSchemaSource.get_default();
    if (!source?.lookup(schemaId, true))
        return null;
    return new Gio.Settings({schema_id: schemaId});
}

function makeCardHeader(iconName, title, rightWidgets = []) {
    const header = new St.BoxLayout({
        style_class: 'pilly-hub-card-header',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });

    header.add_child(new St.Icon({
        style_class: 'pilly-hub-card-icon',
        icon_name: iconName,
        y_align: Clutter.ActorAlign.CENTER,
    }));

    const titleLabel = new St.Label({
        style_class: 'pilly-hub-card-title',
        text: title,
        x_expand: true,
        x_align: Clutter.ActorAlign.START,
        y_align: Clutter.ActorAlign.CENTER,
    });
    header.add_child(titleLabel);

    for (const w of rightWidgets)
        header.add_child(w);

    return header;
}

export class UtilitiesHub {
    constructor({extensionPath, mediaController, getBatteryState, getTimeOfDayMeta, onRequestClose}) {
        this._extensionPath = extensionPath;
        this._media = mediaController;
        this._getBatteryState = getBatteryState;
        this._getTimeOfDayMeta = getTimeOfDayMeta;
        this._onRequestClose = onRequestClose;

        this._signals = [];
        this._isOpen = false;
        this._grabHelper = null;
        this._pillCaptureId = 0;
        this._noteSaveTimerId = 0;
        this._mediaTickId = 0;
        this._activeTodClass = null;

        const now = GLib.DateTime.new_now_local();
        this._calYear = now.get_year();
        this._calMonth = now.get_month(); // 1..12

        this._shelfItems = this._loadShelf();
        this._mediaState = this._media?.getState() ?? null;
        this._notifSettings = lookupSettings('org.gnome.desktop.notifications');

        this.actor = this._buildRoot();
        this._loadNotes();
        this._renderShelf();
        this._renderCalendar();
        this._bindMessageTray();
    }

    destroy() {
        this.close();
        this._flushNoteSave();

        if (this._noteSaveTimerId) {
            GLib.Source.remove(this._noteSaveTimerId);
            this._noteSaveTimerId = 0;
        }
        if (this._mediaTickId) {
            GLib.Source.remove(this._mediaTickId);
            this._mediaTickId = 0;
        }

        for (const {obj, id} of this._signals)
            obj.disconnect(id);
        this._signals = [];

        this._grabHelper = null;
        this._pillActor = null;
        this._notifSettings = null;
        this._media = null;
        this._getBatteryState = null;
        this._getTimeOfDayMeta = null;
        this._onRequestClose = null;
    }

    _connect(obj, signal, cb) {
        const id = obj.connect(signal, cb);
        this._signals.push({obj, id});
    }

    open(pillActor) {
        this._pillActor = pillActor;
        this._isOpen = true;
        this._pillActor.can_focus = true;

        const now = GLib.DateTime.new_now_local();
        this._calYear = now.get_year();
        this._calMonth = now.get_month();

        this.updateClock();
        this.updateBattery();
        this.updateMedia(this._media?.getState());
        this._renderCalendar();
        this._renderNotifications();
        this._updateDndButton();
        this._syncMediaTick();

        if (!this._grabHelper) {
            this._grabHelper = new GrabHelper.GrabHelper(this._pillActor, {
                actionMode: Shell.ActionMode.POPUP,
            });
        }

        if (!this._pillCaptureId) {
            this._pillCaptureId = this._pillActor.connect('captured-event', (_actor, event) =>
                this._onPillCapturedEvent(event)
            );
        }

        const grabbed = this._grabHelper.grab({
            actor: this._pillActor,
            onUngrab: () => {
                if (this._isOpen)
                    this._onRequestClose?.();
            },
        });

        if (grabbed)
            global.stage.set_key_focus(this._pillActor);
    }

    close() {
        const wasOpen = this._isOpen;
        this._isOpen = false;
        this._scratchCard?.remove_style_class_name('pilly-hub-card-focused');
        this._flushNoteSave();

        if (this._pillCaptureId && this._pillActor) {
            this._pillActor.disconnect(this._pillCaptureId);
            this._pillCaptureId = 0;
        }

        if (this._grabHelper && this._pillActor && this._grabHelper.isActorGrabbed(this._pillActor))
            this._grabHelper.ungrab({actor: this._pillActor});

        if (wasOpen && this._pillActor)
            this._pillActor.can_focus = false;

        if (this._mediaTickId) {
            GLib.Source.remove(this._mediaTickId);
            this._mediaTickId = 0;
        }
    }

    _isScratchFocused() {
        if (!this._scratchEntry)
            return false;
        const focus = global.stage.key_focus;
        return Boolean(
            focus &&
            (focus === this._scratchEntry.clutter_text || this._scratchEntry.contains(focus))
        );
    }

    _onPillCapturedEvent(event) {
        if (!this._isOpen || !this._pillActor)
            return Clutter.EVENT_PROPAGATE;

        if (event.type() === Clutter.EventType.BUTTON_PRESS && this._isScratchFocused()) {
            const [x, y] = event.get_coords();
            const [ex, ey] = this._scratchEntry.get_transformed_position();
            const [ew, eh] = this._scratchEntry.get_transformed_size();
            const insideEntry = x >= ex && x <= ex + ew && y >= ey && y <= ey + eh;
            if (!insideEntry)
                this._releaseScratchFocus();
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _engageScratchFocus() {
        if (!this._isOpen || !this._scratchEntry)
            return;

        this._scratchCard?.add_style_class_name('pilly-hub-card-focused');
        global.stage.set_key_focus(this._scratchEntry.clutter_text);
    }

    _releaseScratchFocus() {
        this._scratchCard?.remove_style_class_name('pilly-hub-card-focused');
        if (this._isOpen && this._pillActor && this._isScratchFocused())
            global.stage.set_key_focus(this._pillActor);
    }

    _buildRoot() {
        const root = new St.BoxLayout({
            style_class: 'pilly-hub',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            clip_to_allocation: true,
            visible: false,
        });

        // 3x2 homogeneous utility bento grid
        const gridLayout = new Clutter.GridLayout({
            row_homogeneous: true,
            column_homogeneous: true,
            row_spacing: 10,
            column_spacing: 10,
        });
        const grid = new St.Widget({
            style_class: 'pilly-hub-grid',
            layout_manager: gridLayout,
            x_expand: true,
            y_expand: true,
        });

        gridLayout.attach(this._buildDateTimeCard(), 0, 0, 1, 1);
        gridLayout.attach(this._buildMediaCard(), 1, 0, 1, 1);
        gridLayout.attach(this._buildCalendarCard(), 2, 0, 1, 1);
        gridLayout.attach(this._buildFileShelfCard(), 0, 1, 1, 1);
        gridLayout.attach(this._buildScratchpadCard(), 1, 1, 1, 1);
        gridLayout.attach(this._buildNotificationsCard(), 2, 1, 1, 1);

        root.add_child(grid);
        return root;
    }

    // --- 1. Date & Time Card ---

    _buildDateTimeCard() {
        const card = new St.BoxLayout({
            style_class: 'pilly-hub-card pilly-hub-datetime-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        card.add_child(makeCardHeader('preferences-system-time-symbolic', 'Date & Time'));

        const body = new St.BoxLayout({
            style_class: 'pilly-hub-datetime-body',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const clockRow = new St.BoxLayout({
            style_class: 'pilly-hub-clock-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._hubTimeLabel = new St.Label({
            style_class: 'pilly-hub-big-time',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hubTimeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        clockRow.add_child(this._hubTimeLabel);

        this._hubTodIcon = new St.Icon({
            style_class: 'pilly-hub-tod-icon',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        clockRow.add_child(this._hubTodIcon);
        body.add_child(clockRow);

        this._hubDayLabel = new St.Label({
            style_class: 'pilly-hub-day',
            x_align: Clutter.ActorAlign.START,
        });
        body.add_child(this._hubDayLabel);

        this._hubDateLabel = new St.Label({
            style_class: 'pilly-hub-date',
            x_align: Clutter.ActorAlign.START,
        });
        this._hubDateLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        body.add_child(this._hubDateLabel);

        this._hubStatusBadge = new St.Label({
            style_class: 'pilly-hub-meta-badge',
            x_align: Clutter.ActorAlign.START,
            visible: false,
        });
        body.add_child(this._hubStatusBadge);

        card.add_child(body);
        return card;
    }

    updateClock() {
        const now = GLib.DateTime.new_now_local();
        if (this._hubTimeLabel)
            this._hubTimeLabel.text = now.format('%H:%M') ?? '';
        if (this._hubDayLabel)
            this._hubDayLabel.text = now.format('%A') ?? '';
        if (this._hubDateLabel) {
            const day = now.get_day_of_month();
            const month = now.format('%B') ?? '';
            const year = now.get_year();
            this._hubDateLabel.text = `${day}${ordinalSuffix(day)} of ${month} ${year}`;
        }

        if (this._hubTodIcon && this._getTimeOfDayMeta) {
            const meta = this._getTimeOfDayMeta(now.get_hour());
            if (this._activeTodClass !== meta.styleClass) {
                if (this._activeTodClass)
                    this._hubTodIcon.remove_style_class_name(this._activeTodClass);
                this._activeTodClass = meta.styleClass;
                this._hubTodIcon.add_style_class_name(meta.styleClass);

                const file = Gio.File.new_for_path(`${this._extensionPath}/icons/${meta.filename}`);
                this._hubTodIcon.gicon = file.query_exists(null)
                    ? new Gio.FileIcon({file})
                    : Gio.ThemedIcon.new_from_names(meta.fallback);
            }
        }
    }

    updateBattery() {
        if (!this._hubStatusBadge || !this._getBatteryState)
            return;
        const {isCharging, percentage} = this._getBatteryState();
        if (isCharging) {
            this._hubStatusBadge.text = `Charging · ${Math.round(percentage)}%`;
            this._hubStatusBadge.visible = true;
        } else {
            this._hubStatusBadge.visible = false;
        }
    }

    // --- 2. Media Controls Card ---

    _buildMediaCard() {
        const card = new St.BoxLayout({
            style_class: 'pilly-hub-card pilly-hub-media-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        card.add_child(makeCardHeader('audio-x-generic-symbolic', 'Media'));

        this._hubMediaEmpty = new St.BoxLayout({
            style_class: 'pilly-hub-empty',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hubMediaEmpty.add_child(new St.Icon({
            style_class: 'pilly-hub-empty-icon',
            icon_name: 'audio-x-generic-symbolic',
        }));
        this._hubMediaEmpty.add_child(new St.Label({
            style_class: 'pilly-hub-empty-label',
            text: 'Nothing playing',
        }));

        this._hubMediaBody = new St.BoxLayout({
            style_class: 'pilly-hub-media-body',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        const infoRow = new St.BoxLayout({
            style_class: 'pilly-hub-media-info',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._hubMediaIcon = new St.Icon({
            style_class: 'pilly-hub-media-app-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        infoRow.add_child(this._hubMediaIcon);

        const textStack = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._hubMediaTitle = new St.Label({
            style_class: 'pilly-hub-media-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._hubMediaTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textStack.add_child(this._hubMediaTitle);

        this._hubMediaArtist = new St.Label({
            style_class: 'pilly-hub-media-artist',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._hubMediaArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textStack.add_child(this._hubMediaArtist);

        infoRow.add_child(textStack);
        this._hubMediaBody.add_child(infoRow);

        // Track bar + timestamps
        const trackRow = new St.BoxLayout({
            style_class: 'pilly-media-track-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._hubMediaPos = new St.Label({
            style_class: 'pilly-media-time',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hubMediaPos.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        trackRow.add_child(this._hubMediaPos);

        this._hubTrackBar = new St.DrawingArea({
            style_class: 'pilly-media-track-bar',
            reactive: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._hubTrackBar, 'repaint', area => this._drawHubTrackBar(area));
        this._connect(this._hubTrackBar, 'button-press-event', (actor, event) => {
            if (!this._mediaState?.canSeek || !this._mediaState?.lengthUs)
                return Clutter.EVENT_PROPAGATE;
            const [stageX, stageY] = event.get_coords();
            const [ok, localX] = actor.transform_stage_point(stageX, stageY);
            if (!ok || actor.width <= 0)
                return Clutter.EVENT_STOP;
            this._media?.seekToFraction(Math.max(0, Math.min(1, localX / actor.width)));
            this._updateHubMediaProgress();
            return Clutter.EVENT_STOP;
        });
        trackRow.add_child(this._hubTrackBar);

        this._hubMediaDur = new St.Label({
            style_class: 'pilly-media-time',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hubMediaDur.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        trackRow.add_child(this._hubMediaDur);

        this._hubMediaBody.add_child(trackRow);

        const controls = new St.BoxLayout({
            style_class: 'pilly-media-controls pilly-hub-media-controls',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            y_expand: true,
        });

        const prevBtn = new St.Button({
            style_class: 'pilly-media-btn',
            child: new St.Icon({style_class: 'pilly-media-btn-icon', icon_name: 'media-skip-backward-symbolic'}),
            can_focus: false,
        });
        this._connect(prevBtn, 'clicked', () => this._media?.previous());
        controls.add_child(prevBtn);

        this._hubPlayIcon = new St.Icon({
            style_class: 'pilly-media-btn-icon pilly-media-play-icon',
            icon_name: 'media-playback-pause-symbolic',
        });
        const playBtn = new St.Button({
            style_class: 'pilly-media-btn pilly-media-btn-primary',
            child: this._hubPlayIcon,
            can_focus: false,
        });
        this._connect(playBtn, 'clicked', () => this._media?.playPause());
        controls.add_child(playBtn);

        const nextBtn = new St.Button({
            style_class: 'pilly-media-btn',
            child: new St.Icon({style_class: 'pilly-media-btn-icon', icon_name: 'media-skip-forward-symbolic'}),
            can_focus: false,
        });
        this._connect(nextBtn, 'clicked', () => this._media?.next());
        controls.add_child(nextBtn);

        this._hubMediaBody.add_child(controls);

        card.add_child(this._hubMediaEmpty);
        card.add_child(this._hubMediaBody);
        return card;
    }

    updateMedia(state) {
        if (!state)
            return;
        this._mediaState = state;

        const avail = Boolean(state.available);
        if (this._hubMediaEmpty)
            this._hubMediaEmpty.visible = !avail;
        if (this._hubMediaBody)
            this._hubMediaBody.visible = avail;

        if (!avail) {
            this._syncMediaTick();
            return;
        }

        if (this._hubMediaIcon)
            this._hubMediaIcon.gicon = state.appIcon;
        if (this._hubMediaTitle)
            this._hubMediaTitle.text = state.title || state.appName || 'Media';
        if (this._hubMediaArtist) {
            const sub = state.artist || state.appName || '';
            this._hubMediaArtist.text = sub;
            this._hubMediaArtist.visible = Boolean(sub && sub !== this._hubMediaTitle.text);
        }
        if (this._hubPlayIcon) {
            this._hubPlayIcon.icon_name = state.isPlaying
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
        }

        this._updateHubMediaProgress();
        this._syncMediaTick();
    }

    _syncMediaTick() {
        const shouldTick = Boolean(this._isOpen && this._mediaState?.isPlaying);
        if (shouldTick && !this._mediaTickId) {
            this._mediaTickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                if (!this._isOpen || !this._mediaState?.isPlaying) {
                    this._mediaTickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._updateHubMediaProgress();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!shouldTick && this._mediaTickId) {
            GLib.Source.remove(this._mediaTickId);
            this._mediaTickId = 0;
        }
    }

    _updateHubMediaProgress() {
        if (!this._hubTrackBar)
            return;
        const state = this._media?.getState() ?? this._mediaState;
        this._mediaState = state;

        const hasLength = state.lengthUs > 0;
        if (this._hubMediaPos) {
            this._hubMediaPos.visible = hasLength;
            if (hasLength)
                this._hubMediaPos.text = formatDuration(state.positionUs);
        }
        if (this._hubMediaDur) {
            this._hubMediaDur.visible = hasLength;
            if (hasLength)
                this._hubMediaDur.text = formatDuration(state.lengthUs);
        }
        this._hubTrackBar.queue_repaint();
    }

    _drawHubTrackBar(area) {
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

        cr.setSourceRGBA(1, 1, 1, 0.20);
        drawCapsule(0, width);

        if (fraction > 0) {
            cr.setSourceRGBA(1, 1, 1, hasLength ? 0.95 : 0.45);
            drawCapsule(0, width * fraction);
        }

        if (hasLength) {
            const thumbR = Math.max(barHeight * 0.72, 3.5);
            const thumbX = Math.max(thumbR, Math.min(width - thumbR, width * fraction));
            cr.setSourceRGBA(1, 1, 1, 1.0);
            cr.arc(thumbX, height / 2, thumbR, 0, 2 * Math.PI);
            cr.fill();
        }

        cr.$dispose();
    }

    // --- 3. Calendar Card ---

    _buildCalendarCard() {
        const card = new St.BoxLayout({
            style_class: 'pilly-hub-card pilly-hub-calendar-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        const prevBtn = new St.Button({
            style_class: 'pilly-hub-mini-btn',
            child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'go-previous-symbolic'}),
            can_focus: false,
        });
        this._connect(prevBtn, 'clicked', () => this._stepCalendarMonth(-1));

        this._calMonthBtn = new St.Button({
            style_class: 'pilly-hub-cal-month-btn',
            label: '',
            can_focus: false,
        });
        this._connect(this._calMonthBtn, 'clicked', () => {
            const now = GLib.DateTime.new_now_local();
            this._calYear = now.get_year();
            this._calMonth = now.get_month();
            this._renderCalendar();
        });

        const nextBtn = new St.Button({
            style_class: 'pilly-hub-mini-btn',
            child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'go-next-symbolic'}),
            can_focus: false,
        });
        this._connect(nextBtn, 'clicked', () => this._stepCalendarMonth(1));

        card.add_child(makeCardHeader('x-office-calendar-symbolic', 'Calendar', [
            prevBtn,
            this._calMonthBtn,
            nextBtn,
        ]));

        this._calGridLayout = new Clutter.GridLayout({
            column_homogeneous: true,
            row_homogeneous: true,
            column_spacing: 1,
            row_spacing: 1,
        });
        this._calGrid = new St.Widget({
            style_class: 'pilly-hub-cal-grid',
            layout_manager: this._calGridLayout,
            x_expand: true,
            y_expand: true,
        });

        card.add_child(this._calGrid);
        return card;
    }

    _stepCalendarMonth(delta) {
        this._calMonth += delta;
        if (this._calMonth < 1) {
            this._calMonth = 12;
            this._calYear -= 1;
        } else if (this._calMonth > 12) {
            this._calMonth = 1;
            this._calYear += 1;
        }
        this._renderCalendar();
    }

    _renderCalendar() {
        if (!this._calGrid || !this._calGridLayout)
            return;

        this._calGrid.destroy_all_children();

        const shortMonth = MONTH_NAMES[this._calMonth - 1].slice(0, 3);
        this._calMonthBtn.label = `${shortMonth} ${this._calYear}`;

        for (let c = 0; c < 7; c++) {
            const hdr = new St.Label({
                style_class: 'pilly-hub-cal-dow',
                text: WEEKDAY_HEADERS[c],
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._calGridLayout.attach(hdr, c, 0, 1, 1);
        }

        const now = GLib.DateTime.new_now_local();
        const todayY = now.get_year();
        const todayM = now.get_month();
        const todayD = now.get_day_of_month();

        const firstOfMonth = new Date(this._calYear, this._calMonth - 1, 1);
        const startOffset = (firstOfMonth.getDay() + 6) % 7; // Monday = 0
        const daysInMonth = new Date(this._calYear, this._calMonth, 0).getDate();
        const daysInPrevMonth = new Date(this._calYear, this._calMonth - 1, 0).getDate();

        for (let i = 0; i < 42; i++) {
            const col = i % 7;
            const row = Math.floor(i / 7) + 1;
            let dayNum;
            let isCurrentMonth = true;

            if (i < startOffset) {
                dayNum = daysInPrevMonth - startOffset + i + 1;
                isCurrentMonth = false;
            } else if (i >= startOffset + daysInMonth) {
                dayNum = i - startOffset - daysInMonth + 1;
                isCurrentMonth = false;
            } else {
                dayNum = i - startOffset + 1;
            }

            const isToday =
                isCurrentMonth &&
                this._calYear === todayY &&
                this._calMonth === todayM &&
                dayNum === todayD;

            let cellCls = 'pilly-hub-cal-cell';
            let textCls = 'pilly-hub-cal-day';
            if (!isCurrentMonth)
                textCls += ' pilly-hub-cal-day-muted';
            if (isToday) {
                cellCls += ' pilly-hub-cal-cell-today';
                textCls += ' pilly-hub-cal-day-today';
            }

            const dayLabel = new St.Label({
                style_class: textCls,
                text: String(dayNum),
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            dayLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

            const cell = new St.Bin({
                style_class: cellCls,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: dayLabel,
            });
            this._calGridLayout.attach(cell, col, row, 1, 1);
        }
    }

    // --- 4. File Shelf Card ---

    _buildFileShelfCard() {
        const card = new St.BoxLayout({
            style_class: 'pilly-hub-card pilly-hub-shelf-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        const pasteBtn = new St.Button({
            style_class: 'pilly-hub-action-pill',
            label: '+ Paste',
            can_focus: false,
        });
        this._connect(pasteBtn, 'clicked', () => this._pasteFilesToShelf());

        this._shelfClearBtn = new St.Button({
            style_class: 'pilly-hub-mini-btn',
            child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'user-trash-symbolic'}),
            can_focus: false,
            visible: false,
        });
        this._connect(this._shelfClearBtn, 'clicked', () => {
            this._shelfItems = [];
            this._saveShelf();
            this._renderShelf();
        });

        card.add_child(makeCardHeader('folder-symbolic', 'File Shelf', [pasteBtn, this._shelfClearBtn]));

        const scroll = new St.ScrollView({
            style_class: 'pilly-hub-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            enable_mouse_scrolling: true,
            x_expand: true,
            y_expand: true,
        });

        this._shelfList = new St.BoxLayout({
            style_class: 'pilly-hub-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        scroll.set_child(this._shelfList);
        card.add_child(scroll);

        return card;
    }

    _loadShelf() {
        try {
            const file = Gio.File.new_for_path(SHELF_PATH);
            if (!file.query_exists(null))
                return [];
            const [ok, contents] = file.load_contents(null);
            if (!ok)
                return [];
            const parsed = JSON.parse(new TextDecoder('utf-8').decode(contents));
            return Array.isArray(parsed) ? parsed.filter(u => typeof u === 'string') : [];
        } catch {
            return [];
        }
    }

    _saveShelf() {
        try {
            ensureDataDir();
            const file = Gio.File.new_for_path(SHELF_PATH);
            file.replace_contents(
                JSON.stringify(this._shelfItems, null, 2),
                null,
                false,
                Gio.FileCreateFlags.NONE,
                null
            );
        } catch (e) {
            console.error(`[Pilly] Failed to save shelf: ${e.message}`);
        }
    }

    _pasteFilesToShelf() {
        const clipboard = St.Clipboard.get_default();
        const handleRaw = text => {
            const uris = this._extractUrisFromText(text);
            if (uris.length === 0)
                return false;

            let changed = false;
            for (const uri of uris) {
                if (!this._shelfItems.includes(uri)) {
                    this._shelfItems.unshift(uri);
                    changed = true;
                }
            }
            if (changed) {
                this._shelfItems = this._shelfItems.slice(0, 20);
                this._saveShelf();
                this._renderShelf();
            }
            return true;
        };

        clipboard.get_content(St.ClipboardType.CLIPBOARD, 'x-special/gnome-copied-files', (_cb, bytes) => {
            if (handleRaw(decodeBytes(bytes)))
                return;
            clipboard.get_content(St.ClipboardType.CLIPBOARD, 'text/uri-list', (_cb2, uriBytes) => {
                if (handleRaw(decodeBytes(uriBytes)))
                    return;
                clipboard.get_text(St.ClipboardType.CLIPBOARD, (_cb3, text) => {
                    handleRaw(text || '');
                });
            });
        });
    }

    _extractUrisFromText(text) {
        if (!text)
            return [];
        const uris = [];
        for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line === 'copy' || line === 'cut' || line.startsWith('#'))
                continue;
            if (line.startsWith('file://')) {
                uris.push(line);
            } else if (line.startsWith('/') || line.startsWith('~/')) {
                const expanded = line.startsWith('~/')
                    ? GLib.build_filenamev([GLib.get_home_dir(), line.slice(2)])
                    : line;
                const file = Gio.File.new_for_path(expanded);
                if (file.query_exists(null))
                    uris.push(file.get_uri());
            }
        }
        return uris;
    }

    _renderShelf() {
        if (!this._shelfList)
            return;

        this._shelfList.destroy_all_children();
        if (this._shelfClearBtn)
            this._shelfClearBtn.visible = this._shelfItems.length > 0;

        if (this._shelfItems.length === 0) {
            const empty = new St.Label({
                style_class: 'pilly-hub-empty-label pilly-hub-empty-inline',
                text: 'Copy files (Ctrl+C), then click + Paste',
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
            });
            empty.clutter_text.line_wrap = true;
            this._shelfList.add_child(empty);
            return;
        }

        for (const uri of this._shelfItems) {
            const file = Gio.File.new_for_uri(uri);
            let displayName = file.get_basename() || uri;
            let gicon = Gio.ThemedIcon.new_from_names(['text-x-generic-symbolic']);

            try {
                const info = file.query_info(
                    'standard::display-name,standard::icon',
                    Gio.FileQueryInfoFlags.NONE,
                    null
                );
                displayName = info.get_display_name() || displayName;
                gicon = info.get_icon() || gicon;
            } catch {
                // Keep basename & generic icon if file is currently unmounted/moved
            }

            const row = new St.BoxLayout({
                style_class: 'pilly-hub-row',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const openBtn = new St.Button({
                style_class: 'pilly-hub-row-main',
                x_expand: true,
                can_focus: false,
            });
            const openInner = new St.BoxLayout({
                style_class: 'pilly-hub-row-inner',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            openInner.add_child(new St.Icon({
                style_class: 'pilly-hub-row-icon',
                gicon,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const nameLabel = new St.Label({
                style_class: 'pilly-hub-row-label',
                text: displayName,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.CENTER,
            });
            nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            openInner.add_child(nameLabel);
            openBtn.set_child(openInner);

            openBtn.connect('clicked', () => {
                try {
                    Gio.AppInfo.launch_default_for_uri(uri, null);
                    this._onRequestClose?.();
                } catch (e) {
                    console.error(`[Pilly] Failed to open ${uri}: ${e.message}`);
                }
            });
            row.add_child(openBtn);

            const copyBtn = new St.Button({
                style_class: 'pilly-hub-mini-btn',
                child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'edit-copy-symbolic'}),
                can_focus: false,
            });
            copyBtn.connect('clicked', () => {
                const path = file.get_path() || uri;
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, path);
            });
            row.add_child(copyBtn);

            const removeBtn = new St.Button({
                style_class: 'pilly-hub-mini-btn',
                child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'window-close-symbolic'}),
                can_focus: false,
            });
            removeBtn.connect('clicked', () => {
                this._shelfItems = this._shelfItems.filter(item => item !== uri);
                this._saveShelf();
                this._renderShelf();
            });
            row.add_child(removeBtn);

            this._shelfList.add_child(row);
        }
    }

    // --- 5. Scratch Note Pad Card ---

    _buildScratchpadCard() {
        const card = new St.BoxLayout({
            style_class: 'pilly-hub-card pilly-hub-scratch-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._scratchCard = card;

        const copyBtn = new St.Button({
            style_class: 'pilly-hub-mini-btn',
            child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'edit-copy-symbolic'}),
            can_focus: false,
        });
        this._connect(copyBtn, 'clicked', () => {
            const text = this._scratchEntry?.get_text() || '';
            if (text)
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        });

        const clearBtn = new St.Button({
            style_class: 'pilly-hub-mini-btn',
            child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'edit-clear-symbolic'}),
            can_focus: false,
        });
        this._connect(clearBtn, 'clicked', () => {
            if (this._scratchEntry) {
                this._scratchEntry.set_text('');
                this._saveNotesNow();
            }
        });

        card.add_child(makeCardHeader('document-edit-symbolic', 'Scratch Pad', [copyBtn, clearBtn]));

        const scroll = new St.ScrollView({
            style_class: 'pilly-hub-scroll pilly-hub-scratch-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            enable_mouse_scrolling: true,
            x_expand: true,
            y_expand: true,
        });

        const entryBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        this._scratchEntry = new St.Entry({
            style_class: 'pilly-hub-scratch-entry',
            hint_text: 'Click to jot a quick note...',
            can_focus: true,
            track_hover: true,
            x_expand: true,
            y_expand: true,
        });

        const ct = this._scratchEntry.clutter_text;
        ct.single_line_mode = false;
        ct.line_wrap = true;
        ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        ct.activatable = false;

        this._connect(this._scratchEntry, 'button-press-event', () => {
            this._engageScratchFocus();
            return Clutter.EVENT_PROPAGATE;
        });

        this._connect(ct, 'key-focus-in', () => {
            this._scratchCard?.add_style_class_name('pilly-hub-card-focused');
        });
        this._connect(ct, 'key-focus-out', () => {
            this._scratchCard?.remove_style_class_name('pilly-hub-card-focused');
        });
        this._connect(ct, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._releaseScratchFocus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._connect(ct, 'text-changed', () => this._scheduleNoteSave());

        entryBox.add_child(this._scratchEntry);
        scroll.set_child(entryBox);
        card.add_child(scroll);

        return card;
    }

    _loadNotes() {
        try {
            const file = Gio.File.new_for_path(NOTES_PATH);
            if (!file.query_exists(null))
                return;
            const [ok, contents] = file.load_contents(null);
            if (ok && this._scratchEntry)
                this._scratchEntry.set_text(new TextDecoder('utf-8').decode(contents));
        } catch {
            // Start empty on read error
        }
    }

    _scheduleNoteSave() {
        if (this._noteSaveTimerId)
            GLib.Source.remove(this._noteSaveTimerId);
        this._noteSaveTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._noteSaveTimerId = 0;
            this._saveNotesNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flushNoteSave() {
        if (this._noteSaveTimerId) {
            GLib.Source.remove(this._noteSaveTimerId);
            this._noteSaveTimerId = 0;
            this._saveNotesNow();
        }
    }

    _saveNotesNow() {
        if (!this._scratchEntry)
            return;
        try {
            ensureDataDir();
            const file = Gio.File.new_for_path(NOTES_PATH);
            file.replace_contents(
                this._scratchEntry.get_text() || '',
                null,
                false,
                Gio.FileCreateFlags.NONE,
                null
            );
        } catch (e) {
            console.error(`[Pilly] Failed to save scratch notes: ${e.message}`);
        }
    }

    // --- 6. Notification Centre Card ---

    _buildNotificationsCard() {
        const card = new St.BoxLayout({
            style_class: 'pilly-hub-card pilly-hub-notif-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        this._dndIcon = new St.Icon({
            style_class: 'pilly-hub-mini-icon',
            icon_name: 'preferences-system-notifications-symbolic',
        });
        this._dndBtn = new St.Button({
            style_class: 'pilly-hub-mini-btn',
            child: this._dndIcon,
            can_focus: false,
        });
        this._connect(this._dndBtn, 'clicked', () => {
            if (!this._notifSettings)
                return;
            const showBanners = this._notifSettings.get_boolean('show-banners');
            this._notifSettings.set_boolean('show-banners', !showBanners);
            this._updateDndButton();
        });

        this._notifClearBtn = new St.Button({
            style_class: 'pilly-hub-action-pill',
            label: 'Clear',
            can_focus: false,
            visible: false,
        });
        this._connect(this._notifClearBtn, 'clicked', () => this._clearAllNotifications());

        card.add_child(makeCardHeader('preferences-system-notifications-symbolic', 'Notifications', [
            this._dndBtn,
            this._notifClearBtn,
        ]));

        const scroll = new St.ScrollView({
            style_class: 'pilly-hub-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            enable_mouse_scrolling: true,
            x_expand: true,
            y_expand: true,
        });

        this._notifList = new St.BoxLayout({
            style_class: 'pilly-hub-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        scroll.set_child(this._notifList);
        card.add_child(scroll);

        if (this._notifSettings)
            this._connect(this._notifSettings, 'changed::show-banners', () => this._updateDndButton());

        return card;
    }

    refreshNotifications() {
        if (this._isOpen)
            this._renderNotifications();
    }

    _bindMessageTray() {
        if (!Main.messageTray)
            return;

        this._connect(Main.messageTray, 'source-added', () => {
            if (this._isOpen)
                this._renderNotifications();
        });
        this._connect(Main.messageTray, 'source-removed', () => {
            if (this._isOpen)
                this._renderNotifications();
        });
    }

    _updateDndButton() {
        if (!this._dndIcon || !this._dndBtn || !this._notifSettings)
            return;
        const dnd = !this._notifSettings.get_boolean('show-banners');
        this._dndIcon.icon_name = dnd
            ? 'notifications-disabled-symbolic'
            : 'preferences-system-notifications-symbolic';
        if (dnd)
            this._dndBtn.add_style_class_name('pilly-hub-dnd-active');
        else
            this._dndBtn.remove_style_class_name('pilly-hub-dnd-active');
    }

    _collectNotifications() {
        const items = [];
        const sources = Main.messageTray?.getSources?.() ?? [];
        for (const source of sources) {
            const notifs = source?.notifications ?? [];
            for (const notif of notifs) {
                if (!notif)
                    continue;
                items.push({source, notif});
            }
        }
        return items.reverse();
    }

    _clearAllNotifications() {
        const items = this._collectNotifications();
        for (const {notif} of items) {
            if (notif.resident)
                continue;
            try {
                notif.destroy(MessageTray.NotificationDestroyedReason.DISMISSED);
            } catch {
                // Ignore already-disposed notifications
            }
        }
        this._renderNotifications();
    }

    _renderNotifications() {
        if (!this._notifList)
            return;

        this._notifList.destroy_all_children();
        const items = this._collectNotifications();

        if (this._notifClearBtn)
            this._notifClearBtn.visible = items.some(({notif}) => !notif.resident);

        if (items.length === 0) {
            const empty = new St.Label({
                style_class: 'pilly-hub-empty-label pilly-hub-empty-inline',
                text: 'No notifications',
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
            });
            this._notifList.add_child(empty);
            return;
        }

        for (const {source, notif} of items) {
            const row = new St.BoxLayout({
                style_class: 'pilly-hub-row pilly-hub-notif-row',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const mainBtn = new St.Button({
                style_class: 'pilly-hub-row-main',
                x_expand: true,
                can_focus: false,
            });
            const inner = new St.BoxLayout({
                style_class: 'pilly-hub-row-inner',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const gicon =
                notif.gicon ||
                source?.icon ||
                Gio.ThemedIcon.new_from_names([
                    source?.iconName || 'preferences-system-notifications-symbolic',
                ]);

            inner.add_child(new St.Icon({
                style_class: 'pilly-hub-row-icon',
                gicon,
                y_align: Clutter.ActorAlign.CENTER,
            }));

            const textCol = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const titleText = notif.title || source?.title || 'Notification';
            const titleLabel = new St.Label({
                style_class: 'pilly-hub-row-label',
                text: titleText,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
            });
            titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textCol.add_child(titleLabel);

            const bodyText = (notif.body || '').replace(/\s+/g, ' ').trim();
            if (bodyText) {
                const bodyLabel = new St.Label({
                    style_class: 'pilly-hub-notif-body',
                    text: bodyText,
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                });
                bodyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                textCol.add_child(bodyLabel);
            }

            inner.add_child(textCol);
            mainBtn.set_child(inner);

            mainBtn.connect('clicked', () => {
                try {
                    if (typeof notif.activate === 'function')
                        notif.activate();
                    else
                        source?.open?.();
                } catch {
                    // Ignore disposed notifications
                }
                this._onRequestClose?.();
            });
            row.add_child(mainBtn);

            if (!notif.resident) {
                const dismissBtn = new St.Button({
                    style_class: 'pilly-hub-mini-btn',
                    child: new St.Icon({style_class: 'pilly-hub-mini-icon', icon_name: 'window-close-symbolic'}),
                    can_focus: false,
                });
                dismissBtn.connect('clicked', () => {
                    try {
                        notif.destroy(MessageTray.NotificationDestroyedReason.DISMISSED);
                    } catch {
                        // Ignore already-disposed notifications
                    }
                    this._renderNotifications();
                });
                row.add_child(dismissBtn);
            }

            this._notifList.add_child(row);
        }
    }
}
