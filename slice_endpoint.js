// Slice inbox: the web viewer posts its latest slice here ("Gửi sang CAD"), and the
// MineTerra AutoCAD plugin polls for it and draws it into the open map drawing.
//
//   POST /api/slice              body: MineTerraSlice JSON (see buildCadSlicePayload in
//                                public/slicer_ui.js). Reply: { ok, id, levels, polylines, cad }.
//   GET  /api/slice/latest       newest slice, with its Id. 204 if none was ever posted.
//   GET  /api/slice/latest?after=<id>   204 unless a slice newer than <id> exists.
//   GET  /api/slice/head         { id, drawn, ageSeconds } of the newest slice (id 0 if none).
//                                The plugin calls it on start: a slice that is recent and not
//                                drawn yet (sent before AutoCAD / the plugin was loaded) still
//                                gets drawn; anything else counts as already seen.
//   POST /api/slice/ack          body { id }: the plugin drew slice <id>.
//   GET  /api/slice/status       what the web viewer shows next to "Gửi sang CAD":
//                                { cad: { connected, secondsSinceLastPoll }, latestId, drawnId }.
//
// "Connected" means the plugin polled within the last LISTENER_TIMEOUT_MS; it polls every 2 s.
//
// Ids are millisecond timestamps (made strictly increasing), so they stay ordered across a
// server restart. The newest slice is also written to data/latest_slice.json so a restart
// does not lose it.
//
// Self-contained on purpose: to move it to the main (3d-mine) server, copy this file and add
// `app.use('/api/slice', createSliceRouter(dir))` there.

import express from 'express';
import fs from 'fs';
import path from 'path';

const LISTENER_TIMEOUT_MS = 10_000;

export function createSliceRouter(rootDir) {
    const router = express.Router();
    const store = path.join(rootDir, 'data', 'latest_slice.json');

    let latest = null;     // { Id, ReceivedAt, DrawnAt?, ...MineTerraSlice }
    try { latest = JSON.parse(fs.readFileSync(store, 'utf8')); } catch { /* none saved yet */ }

    let lastPollAt = 0;    // when the AutoCAD plugin last asked for slices
    const cadStatus = () => {
        const since = lastPollAt ? Date.now() - lastPollAt : null;
        return { connected: since !== null && since < LISTENER_TIMEOUT_MS, secondsSinceLastPoll: since === null ? null : Math.round(since / 1000) };
    };
    const save = () => {
        fs.mkdirSync(path.dirname(store), { recursive: true });
        fs.writeFile(store, JSON.stringify(latest), err => { if (err) console.error('[slice] could not save:', err.message); });
    };

    router.post('/', (req, res) => {
        const body = req.body;
        if (!body || !Array.isArray(body.Slices))
            return res.status(400).json({ ok: false, error: "Body must be MineTerraSlice JSON with a 'Slices' array." });

        const id = Math.max(Date.now(), (latest?.Id || 0) + 1);
        const { DrawnAt, ...clean } = body;            // a new slice is never "drawn" yet
        latest = { ...clean, Id: id, ReceivedAt: new Date().toISOString() };
        save();

        const polylines = body.Slices.reduce((n, s) => n + (s.Polylines?.length || 0), 0);
        const cad = cadStatus();
        console.log(`[slice] received #${id}: axis ${body.AxisKey}, ${body.Slices.length} levels, ${polylines} polylines (CAD ${cad.connected ? 'connected' : 'NOT connected'})`);
        res.json({ ok: true, id, levels: body.Slices.length, polylines, cad });
    });

    router.get('/head', (req, res) => {
        lastPollAt = Date.now();
        res.json({
            id: latest?.Id || 0,
            drawn: !!latest?.DrawnAt,
            ageSeconds: latest ? Math.round((Date.now() - Date.parse(latest.ReceivedAt)) / 1000) : null,
        });
    });

    router.get('/latest', (req, res) => {
        lastPollAt = Date.now();
        const after = Number(req.query.after) || 0;
        if (!latest || latest.Id <= after) return res.status(204).end();
        const { DrawnAt, ...payload } = latest;
        res.json(payload);
    });

    router.post('/ack', (req, res) => {
        lastPollAt = Date.now();
        const id = Number(req.body?.id);
        if (latest && id === latest.Id && !latest.DrawnAt) {
            latest.DrawnAt = new Date().toISOString();
            save();
            console.log(`[slice] #${id} drawn in AutoCAD`);
        }
        res.json({ ok: true });
    });

    router.get('/status', (req, res) => {
        res.json({ cad: cadStatus(), latestId: latest?.Id || 0, drawnId: latest?.DrawnAt ? latest.Id : 0 });
    });

    return router;
}
