/*
 * VegeCoop System Portal sync API.
 *
 * The portal calls these endpoints when an admin adds, edits or deletes a system,
 * so every system's URL is watched by an HTTP monitor without touching this dashboard.
 *
 * Auth: `Authorization: Bearer <PORTAL_API_KEY>`, the shared key from the environment.
 *
 * Only monitors created here (marked by PORTAL_MARKER in the description) can be
 * changed or deleted through this API; monitors made in the dashboard are never touched.
 */
const express = require("express");
const { R } = require("redbean-node");
const Monitor = require("../model/monitor");
const { MonitorStats } = require("../monitor-stats");
const { UptimeKumaServer } = require("../uptime-kuma-server");
const crypto = require("crypto");
const { getDisableAuthSession } = require("../better-auth");
const apicache = require("../utils/response-cache");
const { log } = require("../../src/util");
const { Notification } = require("../notification");

const PORTAL_MARKER = "Managed by VegeCoop System Portal";
const PORTAL_NOTIFICATION = "VegeCoop Portal";

const router = express.Router();
const server = UptimeKumaServer.getInstance();

/**
 * Accept only requests carrying the shared PORTAL_API_KEY
 * @param {object} request Express request
 * @param {object} response Express response
 * @param {Function} next Next handler
 * @returns {void}
 */
function requirePortalKey(request, response, next) {
    const key = process.env.PORTAL_API_KEY || "";
    const given = Buffer.from((request.headers.authorization || "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(key);
    const ok = key.length >= 16
        && given.length === expected.length
        && crypto.timingSafeEqual(given, expected);

    if (!ok) {
        return response.status(401).json({ ok: false, msg: "Unauthorized" });
    }
    next();
}

/**
 * The Kuma user that owns portal monitors (the single user when auth is disabled)
 * @returns {Promise<string>} User ID
 */
async function ownerID() {
    const { user } = await getDisableAuthSession();
    return user.id;
}

/**
 * Create or update the webhook that reports DOWN / UP to the portal (incident tickets),
 * and attach it to every monitor. Runs on startup when PORTAL_INCIDENT_WEBHOOK is set.
 * @returns {Promise<void>}
 */
async function ensurePortalNotification() {
    const url = process.env.PORTAL_INCIDENT_WEBHOOK;
    const key = process.env.INCIDENT_WEBHOOK_KEY;

    if (!url || !key) {
        return;
    }

    const existing = await R.findOne("notification", " name = ? ", [PORTAL_NOTIFICATION]);
    const config = {
        name: PORTAL_NOTIFICATION,
        type: "webhook",
        webhookURL: url,
        webhookContentType: "json",
        webhookAdditionalHeaders: JSON.stringify({ Authorization: `Bearer ${key}` }),
        isDefault: true,
        applyExisting: true,
    };

    await Notification.save(config, existing?.id, await ownerID());
    log.info("portal-api", "Incident webhook notification is ready");
}

/**
 * Attach the portal webhook to a monitor
 * @param {number} monitorID Monitor ID
 * @returns {Promise<void>}
 */
async function attachPortalNotification(monitorID) {
    const notification = await R.findOne("notification", " name = ? ", [PORTAL_NOTIFICATION]);

    if (!notification) {
        return;
    }

    const linked = await R.findOne("monitor_notification", " monitor_id = ? AND notification_id = ? ", [
        monitorID,
        notification.id,
    ]);

    if (!linked) {
        const relation = R.dispense("monitor_notification");
        relation.monitor_id = monitorID;
        relation.notification_id = notification.id;
        await R.store(relation);
    }
}

class HttpError extends Error {
    /**
     * @param {number} status HTTP status
     * @param {string} message Message for the client
     */
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

/**
 * Validate the request body
 * @param {object} body Request body
 * @returns {{name: string, url: string}} Clean input
 */
function readInput(body) {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const url = typeof body?.url === "string" ? body.url.trim() : "";

    if (!name || name.length > 150) {
        throw new HttpError(422, "name is required (max 150 chars)");
    }

    let parsed;
    try {
        parsed = new URL(url);
    } catch (e) {
        throw new HttpError(422, "url is invalid");
    }

    if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new HttpError(422, "url must be http or https");
    }

    return { name, url };
}

/**
 * Find a monitor this API manages
 * @param {string} id Monitor ID from the path
 * @returns {Promise<object>} Monitor bean
 */
async function findPortalMonitor(id) {
    const monitor = await R.findOne("monitor", " id = ? ", [Number(id)]);

    if (!monitor || monitor.description !== PORTAL_MARKER) {
        throw new HttpError(404, "Monitor not found");
    }

    return monitor;
}

/**
 * (Re)start a monitor, same as the dashboard's resume
 * @param {number} monitorID Monitor ID
 * @returns {Promise<void>}
 */
async function startMonitor(monitorID) {
    await R.exec("UPDATE monitor SET active = 1 WHERE id = ? ", [monitorID]);

    const monitor = await R.findOne("monitor", " id = ? ", [monitorID]);

    if (monitor.id in server.monitorList) {
        await server.monitorList[monitor.id].stop();
    }

    server.monitorList[monitor.id] = monitor;
    await monitor.start(server.io);
}

/**
 * Push the change to open dashboards of the key's owner
 * @param {number|string} userID Owner of the API key
 * @param {number} monitorID Monitor ID
 * @returns {Promise<void>}
 */
async function pushUpdate(userID, monitorID) {
    const list = await server.getMonitorJSONList(monitorID);

    if (list && list[monitorID]) {
        server.io.to(userID).emit("updateMonitorIntoList", list);
    }
}

/**
 * Wrap a handler with JSON error responses
 * @param {Function} handler Async route handler
 * @returns {Function} Express handler
 */
function handle(handler) {
    return async (request, response) => {
        try {
            await handler(request, response);
        } catch (e) {
            const status = e instanceof HttpError ? e.status : 500;

            if (status === 500) {
                log.error("portal-api", e.message);
            }

            response.status(status).json({
                ok: false,
                msg: status === 500 ? "Internal server error" : e.message,
            });
        }
    };
}

// Create
router.post(
    "/api/portal/monitors",
    requirePortalKey,
    handle(async (request, response) => {
        const { name, url } = readInput(request.body);
        const userID = await ownerID();

        const bean = R.dispense("monitor");
        bean.import({
            type: "http",
            name,
            url,
            description: PORTAL_MARKER,
            method: "GET",
            interval: 60,
            retryInterval: 60,
            resendInterval: 0,
            maxretries: 1,
            timeout: 48,
            maxredirects: 10,
            ignoreTls: false,
            upsideDown: false,
            expiryNotification: false,
            accepted_statuscodes_json: JSON.stringify(["200-299"]),
            kafkaProducerBrokers: "[]",
            kafkaProducerSaslOptions: JSON.stringify({ mechanism: "None" }),
            rabbitmqNodes: "[]",
            conditions: "[]",
        });
        bean.user_id = userID;
        bean.validate();

        await R.store(bean);

        try {
            await MonitorStats.initialize(bean.id);
        } catch (e) {
            log.warn("portal-api", `Failed to initialize stats for monitor ${bean.id}: ${e.message}`);
        }

        await attachPortalNotification(bean.id);
        await startMonitor(bean.id);
        await pushUpdate(userID, bean.id);
        apicache.clear();

        log.info("portal-api", `Added monitor ${bean.id} (${name})`);

        response.status(201).json({
            ok: true,
            monitorID: bean.id,
        });
    })
);

// Update name / URL (other settings changed in the dashboard are kept)
router.put(
    "/api/portal/monitors/:id",
    requirePortalKey,
    handle(async (request, response) => {
        const { name, url } = readInput(request.body);
        const monitor = await findPortalMonitor(request.params.id);

        monitor.name = name;
        monitor.url = url;
        await R.store(monitor);

        if (monitor.active) {
            await startMonitor(monitor.id);
        }

        await pushUpdate(await ownerID(), monitor.id);
        apicache.clear();

        response.json({
            ok: true,
            monitorID: monitor.id,
        });
    })
);

// Check settings an engineer approved in the portal (an approved monitoring-rule proposal).
// Only these fields, only within these ranges; anything else is refused.
const PORTAL_SETTINGS = {
    interval: [20, 3600],
    retryInterval: [20, 3600],
    maxretries: [0, 10],
    timeout: [5, 120],
};

router.patch(
    "/api/portal/monitors/:id/settings",
    requirePortalKey,
    handle(async (request, response) => {
        const monitor = await findPortalMonitor(request.params.id);
        const body = request.body || {};
        const keys = Object.keys(body);

        if (keys.length === 0) {
            throw new HttpError(400, "No settings given");
        }

        for (const key of keys) {
            const range = PORTAL_SETTINGS[key];
            const value = body[key];

            if (!range || !Number.isInteger(value) || value < range[0] || value > range[1]) {
                throw new HttpError(400, `Invalid setting: ${key}`);
            }
        }

        // Kuma's own default and limit: the request times out by 80% of the interval
        const interval = body.interval ?? monitor.interval;
        const timeout = body.timeout ?? monitor.timeout;
        if (timeout > interval * 0.8) {
            throw new HttpError(400, "timeout must be at most 80% of interval");
        }

        for (const key of keys) {
            monitor[key] = body[key];
        }
        await R.store(monitor);

        if (monitor.active) {
            await startMonitor(monitor.id);
        }

        await pushUpdate(await ownerID(), monitor.id);
        apicache.clear();

        log.info("portal-api", `Changed ${keys.join(", ")} of monitor ${monitor.id}`);

        response.json({ ok: true, monitorID: monitor.id });
    })
);

// Delete
router.delete(
    "/api/portal/monitors/:id",
    requirePortalKey,
    handle(async (request, response) => {
        const monitor = await findPortalMonitor(request.params.id);

        await Monitor.deleteMonitor(monitor.id);
        server.io.to(await ownerID()).emit("deleteMonitorFromList", monitor.id);
        apicache.clear();

        log.info("portal-api", `Deleted monitor ${monitor.id}`);

        response.json({ ok: true });
    })
);

// Recent heartbeats of any monitor (read-only, for the portal's incident investigation)
router.get(
    "/api/portal/monitors/:id/heartbeats",
    requirePortalKey,
    handle(async (request, response) => {
        const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 500);
        const rows = await R.getAll(
            "SELECT status, msg, time, ping, duration FROM heartbeat WHERE monitor_id = ? ORDER BY time DESC LIMIT ?",
            [Number(request.params.id), limit]
        );

        response.json({ ok: true, heartbeats: rows });
    })
);

router.ensurePortalNotification = ensurePortalNotification;

module.exports = router;
