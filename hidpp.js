import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {isCancelled, logUnlessCancelled} from './utils.js';

Gio._promisify(GioUnix.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'open_readwrite_async');

const LOGITECH_VENDOR_ID = '0000046D';

const BUS_USB = '0003';

// Logitech receiver (Unifying/Bolt/Nano) product ID range
const RECEIVER_PRODUCT_ID_MIN = 0xc500;
const RECEIVER_PRODUCT_ID_MAX = 0xc5ff;

// A receiver the kernel's hid-logitech-dj driver has not claimed
const UNDRIVEN_RECEIVER_DRIVER = 'hid-generic';

const HIDPP_SHORT_MESSAGE_ID = 0x10;
const HIDPP_LONG_MESSAGE_ID = 0x11;
const HIDPP_ERROR = 0x8f;
const HIDPP20_ERROR = 0xff;
const HIDPP_DISCONNECTION_NOTIFICATION = 0x40;
const HIDPP_PERMANENT_DISCONNECTION = 0x02;
const HIDPP_CONNECTION_NOTIFICATION = 0x41;
const HIDPP_LINK_STATUS_MASK = 0x40;
const HIDPP_EVENT_FUNCTION_SW_ID = 0x00;

const RECEIVER_DEVNUMBER = 0xff;
const SET_SHORT_REGISTER = 0x80;
const GET_SHORT_REGISTER = 0x81;
const REG_ENABLE_REPORTS = 0x00;
const REG_CONNECTION_STATE = 0x02;
const FAKE_DEVICE_ARRIVAL = 0x02;

// Measured on the Bolt receiver, which starts with it cleared and then sends no connection notifications
const ENABLE_WIRELESS_NOTIFICATIONS_BYTE = 1;
const ENABLE_WIRELESS_NOTIFICATIONS = 0x01;

const ROOT_FEATURE_INDEX = 0x00;
const ROOT_GET_FEATURE_FUNCTION = 0x00;
// Software ID 0 marks device events
const MAX_SOFTWARE_ID = 0x0f;

const FEATURE_DEVICE_NAME = 0x0005;
const FEATURE_UNIFIED_BATTERY = 0x1004;
const FEATURE_BACKLIGHT = 0x1982;

// Measured on version 3, the IRoot documentation keeps later versions compatible
const BACKLIGHT_MIN_VERSION = 3;
const BACKLIGHT_GET_SETTINGS_FUNCTION = 0;
const BACKLIGHT_SET_SETTINGS_FUNCTION = 1;
const BACKLIGHT_GET_STEPS_FUNCTION = 2;

// Charging, charging slow and complete, as the kernel's hidpp20_unifiedbattery_map_status reads them
const CHARGING_STATUSES = new Set([1, 2, 3]);
const DEVICE_KINDS = new Map([[0, 'keyboard'], [3, 'mouse']]);

const REQUEST_TIMEOUT_SECONDS = 5;
const REFRESH_DEADLINE_SECONDS = 30;

async function tryReadUevent(path, cancellable) {
    try {
        const [contents] = await Gio.File.new_for_path(path).load_contents_async(cancellable);
        return contents;
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            throw e;

        return null;
    }
}

async function undrivenReceiverPath(name, cancellable) {
    const devicePath = `/sys/class/hidraw/${name}/device`;

    const contents = await tryReadUevent(`${devicePath}/uevent`, cancellable);
    if (!contents)
        return null;

    const uevent = new TextDecoder().decode(contents);
    const [, bus, vendor, product] = uevent.match(/HID_ID=([0-9A-F]{4}):([0-9A-F]{8}):([0-9A-F]{8})/);
    const productId = parseInt(product, 16);
    if (bus !== BUS_USB || vendor !== LOGITECH_VENDOR_ID
        || productId < RECEIVER_PRODUCT_ID_MIN || productId > RECEIVER_PRODUCT_ID_MAX)
        return null;

    if (!uevent.includes(`DRIVER=${UNDRIVEN_RECEIVER_DRIVER}\n`))
        return null;

    // The HID++ interface has no input node, unlike the keyboard and mouse interfaces
    if (GLib.file_test(`${devicePath}/input`, GLib.FileTest.IS_DIR))
        return null;

    return `/dev/${name}`;
}

async function discoverUndrivenReceivers(cancellable) {
    const dir = Gio.File.new_for_path('/sys/class/hidraw');
    const enumerator = await dir.enumerate_children_async(
        'standard::name', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
    const names = [];
    for await (const info of enumerator)
        names.push(info.get_name());

    const paths = await Promise.all(names.map(name => undrivenReceiverPath(name, cancellable)));
    return paths.filter(path => path);
}

function isUnpairNotification(data) {
    return data[0] === HIDPP_SHORT_MESSAGE_ID && data[2] === HIDPP_DISCONNECTION_NOTIFICATION
        && data[3] === HIDPP_PERMANENT_DISCONNECTION;
}

function isConnectionNotification(data) {
    return data[0] === HIDPP_SHORT_MESSAGE_ID && data[2] === HIDPP_CONNECTION_NOTIFICATION;
}

// The device-info byte of a connection notification sets this bit while the link is down
function isLinkEstablished(data) {
    return !(data[4] & HIDPP_LINK_STATUS_MASK);
}

// Error replies carry the request's two ID bytes one position later
function isErrorReply(data) {
    return data[2] === HIDPP_ERROR || data[2] === HIDPP20_ERROR;
}

function isRetryable(error, deadline) {
    return error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT) && GLib.get_monotonic_time() < deadline;
}

function isCharging(statusByte) {
    return CHARGING_STATUSES.has(statusByte);
}

// HID++ devices push battery, backlight and status events unsolicited
const HidppReceiverLink = GObject.registerClass({
    Signals: {
        'changed': {},
        'disconnected': {},
        'backlight-key-pressed': {param_types: [GObject.TYPE_STRING, GObject.TYPE_UINT]},
    },
}, class HidppReceiverLink extends GObject.Object {
    static async open(path, logger, cancellable) {
        const ioStream = await Gio.File.new_for_path(path).open_readwrite_async(GLib.PRIORITY_DEFAULT, cancellable);
        const link = new HidppReceiverLink(path, ioStream, logger);

        try {
            // destroy() can run between the finished open and this continuation
            cancellable.set_error_if_cancelled();
        } catch (e) {
            link.destroy();
            throw e;
        }

        return link;
    }

    constructor(path, ioStream, logger) {
        super();

        this.path = path;
        this._logger = logger;
        this._ioStream = ioStream;
        this._input = new GioUnix.InputStream({fd: ioStream.get_input_stream().get_fd(), close_fd: false});
        this._output = ioStream.get_output_stream();
        this._lastWrite = Promise.resolve();
        this._cancellable = new Gio.Cancellable();
        this._waiters = [];
        this._timeoutId = null;
        this._devices = new Map();
        this._queues = new Map();
        this._softwareId = 1;
        this._requestedLevels = new Map();

        this._readLoop();
    }

    destroy() {
        this._cancellable.cancel();

        const waiters = this._waiters;
        this._waiters = [];
        this._removeTimeout();
        waiters.forEach(waiter =>
            waiter.reject(new Gio.IOErrorEnum({code: Gio.IOErrorEnum.CANCELLED, message: 'HID++ link closed'})));
        this._devices.clear();

        // A write in flight keeps the stream busy until its thread returns
        this._lastWrite.then(() => this._ioStream.close_async(GLib.PRIORITY_DEFAULT, null, null));
    }

    getDevices() {
        return [...this._devices].sort(([a], [b]) => a - b).map(([devnumber, {kind, name, percent, charging, backlight}]) => ({
            id: this._deviceId(devnumber),
            kind, name, percent, charging, isBluetooth: false,
            backlight: backlight && {
                level: this._requestedLevels.get(devnumber) ?? backlight.level,
                steps: backlight.steps,
                setLevel: level => this._setBacklightLevel(devnumber, level),
                step: nSteps => this._stepBacklightLevel(devnumber, nSteps),
            },
        }));
    }

    async _readLoop() {
        let bytes;
        try {
            bytes = await this._input.read_bytes_async(32, GLib.PRIORITY_DEFAULT, this._cancellable);
        } catch (e) {
            if (!isCancelled(e)) {
                this.destroy();
                this.emit('disconnected');
            }
            return;
        }

        this._handleReport(bytes.get_data());
        this._readLoop();
    }

    _handleReport(data) {
        if (isConnectionNotification(data)) {
            if (isLinkEstablished(data)) {
                this._enqueue(data[1], () => this._refreshDevice(data[1]));
            } else {
                this._devices.delete(data[1]);
                this.emit('changed');
            }
        }

        if (isUnpairNotification(data)) {
            this._devices.delete(data[1]);
            this.emit('changed');
        }

        this._handleFeatureEvent(data);

        const error = isErrorReply(data);
        const [hi, lo] = error ? [data[3], data[4]] : [data[2], data[3]];
        this._waiters.filter(waiter => data[1] === waiter.devnumber && hi === waiter.hi && lo === waiter.lo)
            .forEach(waiter => error
                ? waiter.reject(new Gio.IOErrorEnum({code: Gio.IOErrorEnum.FAILED, message: `HID++ error 0x${data[5].toString(16)}`}))
                : waiter.resolve(data));
    }

    _handleFeatureEvent(data) {
        if (data[0] !== HIDPP_LONG_MESSAGE_ID || data[3] !== HIDPP_EVENT_FUNCTION_SW_ID)
            return;

        const device = this._devices.get(data[1]);
        if (!device)
            return;

        if (device.batteryFeatureIndex === data[2]) {
            device.percent = data[4];
            device.charging = isCharging(data[6]);
            this.emit('changed');
        } else if (device.backlight?.featureIndex === data[2]) {
            device.backlight.level = data[5];
            this.emit('changed');
            // The keyboard sends this event for its brightness keys, not for writes or for turning its light off and on by itself
            this.emit('backlight-key-pressed', this._deviceId(data[1]), data[5]);
        }
    }

    _request(devnumber, requestId, params = [], long = false) {
        const size = long ? 20 : 7;
        const data = new Uint8Array(size);
        data[0] = long ? HIDPP_LONG_MESSAGE_ID : HIDPP_SHORT_MESSAGE_ID;
        data[1] = devnumber;
        data[2] = (requestId >> 8) & 0xff;
        data[3] = requestId & 0xff;
        data.set(params, 4);

        return new Promise((resolve, reject) => {
            this._cancellable.set_error_if_cancelled();

            const waiter = {
                devnumber, hi: data[2], lo: data[3],
                deadline: GLib.get_monotonic_time() + REQUEST_TIMEOUT_SECONDS * GLib.USEC_PER_SEC,
            };
            const settle = (callback, value) => {
                this._waiters = this._waiters.filter(w => w !== waiter);
                this._syncTimeout();
                callback(value);
            };
            waiter.resolve = reply => settle(resolve, reply);
            waiter.reject = error => settle(reject, error);
            this._waiters.push(waiter);
            this._syncTimeout();

            // hidraw waits for the USB transfer, so writes run in a GIO thread, one at a time as a stream requires
            this._lastWrite = this._lastWrite
                .then(() => this._output.write_bytes_async(new GLib.Bytes(data), GLib.PRIORITY_DEFAULT, this._cancellable))
                .catch(error => {
                    if (this._waiters.includes(waiter))
                        waiter.reject(error);
                });
        });
    }

    _removeTimeout() {
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = null;
        }
    }

    // One timeout runs for the oldest waiter, whose deadline comes first
    _syncTimeout() {
        this._removeTimeout();

        const [oldest] = this._waiters;
        if (!oldest)
            return;

        // A late timeout leaves the next waiter past its deadline
        const seconds = Math.max(0, Math.ceil((oldest.deadline - GLib.get_monotonic_time()) / GLib.USEC_PER_SEC));
        this._timeoutId = GLib.timeout_add_seconds_once(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._timeoutId = null;
            oldest.reject(new Gio.IOErrorEnum({code: Gio.IOErrorEnum.TIMED_OUT, message: 'HID++ request timed out'}));
        });
    }

    // Feature index and function number pack into the request ID
    _callFeature(devnumber, featureIndex, func, params = [], long = false) {
        const requestId = (featureIndex << 8) | (func << 4) | this._softwareId;
        return this._request(devnumber, requestId, params, long);
    }

    // An index of 0 means the device lacks the feature
    async _getFeature(devnumber, featureId) {
        const params = [(featureId >> 8) & 0xff, featureId & 0xff];
        const reply = await this._callFeature(devnumber, ROOT_FEATURE_INDEX, ROOT_GET_FEATURE_FUNCTION, params);
        return {index: reply[4], version: reply[6]};
    }

    async _getBatteryStatus(devnumber, featureIndex) {
        const reply = await this._callFeature(devnumber, featureIndex, 1, [], true);
        return {percent: reply[4], statusByte: reply[6]};
    }

    _deviceId(devnumber) {
        return `${this.path}:${devnumber}`;
    }

    _deviceLabel(devnumber) {
        return `${this.path} devnumber 0x${devnumber.toString(16)}`;
    }

    // The name arrives in chunks of the reply's parameter length, as the kernel's hidpp_get_device_name reads it
    async _getDeviceName(devnumber, featureIndex) {
        const length = (await this._callFeature(devnumber, featureIndex, 0))[4];
        const name = await this._readDeviceNameChunks(devnumber, featureIndex, length, []);
        return new TextDecoder().decode(new Uint8Array(name));
    }

    async _readDeviceNameChunks(devnumber, featureIndex, length, name) {
        if (name.length >= length)
            return name;

        const reply = await this._callFeature(devnumber, featureIndex, 1, [name.length]);
        return this._readDeviceNameChunks(devnumber, featureIndex, length, [...name, ...reply.slice(4, 4 + length - name.length)]);
    }

    async _getDeviceKind(devnumber, featureIndex) {
        const reply = await this._callFeature(devnumber, featureIndex, 2);
        return DEVICE_KINDS.get(reply[4]) ?? 'other';
    }

    async _getBacklight(devnumber) {
        const {index, version} = await this._getFeature(devnumber, FEATURE_BACKLIGHT);
        if (!index || version < BACKLIGHT_MIN_VERSION)
            return null;

        const steps = await this._callFeature(devnumber, index, BACKLIGHT_GET_STEPS_FUNCTION);
        // The count includes level 0, so a single value leaves no level to choose
        if (steps[4] < 2)
            return null;

        const settings = await this._callFeature(devnumber, index, BACKLIGHT_GET_SETTINGS_FUNCTION);
        return {featureIndex: index, steps: steps[4], level: settings[9]};
    }

    // Requests to one device share request IDs, so its tasks run one after another
    _enqueue(devnumber, task) {
        const previous = this._queues.get(devnumber) ?? Promise.resolve();
        this._queues.set(devnumber, previous.then(task));
    }

    // An awake device can miss the timeout and sends no notification afterwards, so a timeout tries again until the deadline
    async _refreshDevice(devnumber, deadline = GLib.get_monotonic_time() + REFRESH_DEADLINE_SECONDS * GLib.USEC_PER_SEC) {
        try {
            const {index: batteryFeatureIndex} = await this._getFeature(devnumber, FEATURE_UNIFIED_BATTERY);
            if (!batteryFeatureIndex) {
                this._devices.delete(devnumber);
                return;
            }

            const [{index: nameFeatureIndex}, {percent, statusByte}] = await Promise.all([
                this._getFeature(devnumber, FEATURE_DEVICE_NAME),
                this._getBatteryStatus(devnumber, batteryFeatureIndex),
            ]);
            const kind = nameFeatureIndex ? await this._getDeviceKind(devnumber, nameFeatureIndex) : 'other';
            const name = nameFeatureIndex ? await this._getDeviceName(devnumber, nameFeatureIndex) : null;
            // A keyboard whose backlight does not answer still shows its battery
            const backlight = await this._getBacklight(devnumber).catch(e => {
                if (isRetryable(e, deadline))
                    throw e;

                logUnlessCancelled(this._logger, e, `${this._deviceLabel(devnumber)} backlight unreadable`);
                return null;
            });

            this._devices.set(devnumber, {kind, name, batteryFeatureIndex, percent, charging: isCharging(statusByte), backlight});
        } catch (e) {
            if (isRetryable(e, deadline)) {
                // A reply arriving after its timeout must not answer the next attempt
                this._softwareId = this._softwareId % MAX_SOFTWARE_ID + 1;
                this._enqueue(devnumber, () => this._refreshDevice(devnumber, deadline));
                return;
            }

            logUnlessCancelled(this._logger, e, `${this._deviceLabel(devnumber)} unresponsive`);
            this._devices.delete(devnumber);
        } finally {
            this.emit('changed');
        }
    }

    // Coalesces drags into one write of the latest level. Emits changed at once, as waking a sleeping keyboard delays the write
    _setBacklightLevel(devnumber, level) {
        const {backlight} = this._devices.get(devnumber);
        if (level === (this._requestedLevels.get(devnumber) ?? backlight.level))
            return;

        const queued = this._requestedLevels.has(devnumber);
        this._requestedLevels.set(devnumber, level);
        if (!queued)
            this._enqueue(devnumber, () => this._writeBacklight(devnumber));
        this.emit('changed');
    }

    // Starts from the level last asked for, since backlight.level changes only once its write is done
    _stepBacklightLevel(devnumber, nSteps) {
        const {backlight} = this._devices.get(devnumber);
        const level = Math.clamp((this._requestedLevels.get(devnumber) ?? backlight.level) + nSteps, 0, backlight.steps - 1);
        this._setBacklightLevel(devnumber, level);
        return level;
    }

    async _writeBacklight(devnumber) {
        const level = this._requestedLevels.get(devnumber);

        // Uses the entry current at run time, a disconnect drops it
        const backlight = this._devices.get(devnumber)?.backlight;
        if (!backlight) {
            this._requestedLevels.delete(devnumber);
            return;
        }

        try {
            // Read-modify-write of the settings, with 0xff in place of the supported and effects bytes. A cleared enabled byte keeps the light off at any level
            const settings = await this._callFeature(devnumber, backlight.featureIndex, BACKLIGHT_GET_SETTINGS_FUNCTION);
            const params = [level ? 1 : settings[4], settings[5], 0xff, level, ...settings.slice(10, 16)];
            await this._callFeature(devnumber, backlight.featureIndex, BACKLIGHT_SET_SETTINGS_FUNCTION, params, true);
        } catch (e) {
            this._requestedLevels.delete(devnumber);
            logUnlessCancelled(this._logger, e, `${this._deviceLabel(devnumber)} backlight write failed`);
            this.emit('changed');
            return;
        }

        backlight.level = level;
        if (this._requestedLevels.get(devnumber) === level)
            this._requestedLevels.delete(devnumber);
        else
            this._enqueue(devnumber, () => this._writeBacklight(devnumber));
        this.emit('changed');
    }

    // Sets one flag and keeps the others, as the kernel's hidpp10_set_register does
    async _enableWirelessNotifications() {
        const reply = await this._request(RECEIVER_DEVNUMBER, (GET_SHORT_REGISTER << 8) | REG_ENABLE_REPORTS);
        const flags = reply.slice(4, 7);
        flags[ENABLE_WIRELESS_NOTIFICATIONS_BYTE] |= ENABLE_WIRELESS_NOTIFICATIONS;
        await this._request(RECEIVER_DEVNUMBER, (SET_SHORT_REGISTER << 8) | REG_ENABLE_REPORTS, flags);
    }

    // The receiver answers with a connection notification per paired device, as hid-logitech-dj does
    async refreshDevices() {
        try {
            await this._enableWirelessNotifications();
            await this._request(RECEIVER_DEVNUMBER, (SET_SHORT_REGISTER << 8) | REG_CONNECTION_STATE, [FAKE_DEVICE_ARRIVAL]);
        } catch (e) {
            logUnlessCancelled(this._logger, e, `refreshDevices on ${this.path} failed`);
        }
    }
});

// Speaks HID++ to receivers the kernel does not drive, reachable through the udev rule in udev/
export const HidppReceiverMonitor = GObject.registerClass({
    Signals: {
        'changed': {},
        'backlight-key-pressed': {param_types: [GObject.TYPE_STRING, GObject.TYPE_UINT]},
    },
}, class HidppReceiverMonitor extends GObject.Object {
    constructor(logger) {
        super();

        this._logger = logger;
        this._cancellable = new Gio.Cancellable();
        this._links = [];
        this._linkPaths = new Set();

        // udev sets the ACL after the node appears, which arrives as an attribute change, while writes arrive as changes
        this._devMonitor = Gio.File.new_for_path('/dev').monitor_directory(Gio.FileMonitorFlags.NONE, null);
        this._devMonitor.connectObject('changed', (_monitor, file, _otherFile, eventType) => {
            if (eventType !== Gio.FileMonitorEvent.CHANGED && eventType !== Gio.FileMonitorEvent.CHANGES_DONE_HINT
                && file.get_basename().startsWith('hidraw'))
                this._connectReceivers();
        }, this);

        this._connectReceivers();
    }

    destroy() {
        this._cancellable.cancel();
        this._devMonitor.disconnectObject(this);
        this._devMonitor.cancel();
        this._devMonitor = null;

        this._links.forEach(link => {
            link.disconnectObject(this);
            link.destroy();
        });
        this._links = [];
    }

    getDevices() {
        return this._links.flatMap(link => link.getDevices());
    }

    async _connectReceivers() {
        let paths;
        try {
            paths = await discoverUndrivenReceivers(this._cancellable);
        } catch (e) {
            logUnlessCancelled(this._logger, e, 'receiver discovery failed');
            return;
        }

        paths.filter(path => !this._linkPaths.has(path)).forEach(path => this._openLink(path));
    }

    async _openLink(path) {
        this._linkPaths.add(path);

        let link;
        try {
            link = await HidppReceiverLink.open(path, this._logger, this._cancellable);
        } catch (e) {
            // The node stays root-only without the udev rule, and until udev has set its ACL
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED))
                logUnlessCancelled(this._logger, e, `${path} open failed`);
            this._linkPaths.delete(path);
            return;
        }

        link.connectObject(
            'changed', () => this.emit('changed'),
            'backlight-key-pressed', (_link, id, level) => this.emit('backlight-key-pressed', id, level),
            'disconnected', () => {
                link.disconnectObject(this);
                this._links = this._links.filter(l => l !== link);
                this._linkPaths.delete(path);
                this.emit('changed');
            },
            this);
        this._links.push(link);
        link.refreshDevices();
    }
});
