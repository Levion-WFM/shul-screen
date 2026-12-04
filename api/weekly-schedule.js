const { neon } = require('@neondatabase/serverless');
const { shabbosSpecial } = require('../lib/shabbos-special');

// Zmanim payload for the printable weekly schedule poster.
//
// Source-of-truth rule: shabbos_zmanim (gabbai-entered) is canonical for
// every field it carries. daily_zmanim (MyZmanim seed) is consulted ONLY
// when the canonical row doesn't carry the field, or the field is empty.
//
// Field map (canonical name -> fallback, if any):
//   parsha            : shabbos_zmanim.parsha            -> daily_zmanim.parsha_hebrew / .parsha_english (Saturday row)
//   candle_lighting   : shabbos_zmanim.candle_lighting   -> daily_zmanim.candle_lighting (Friday row)
//   plag_hamincha     : shabbos_zmanim.plag_hamincha     -> daily_zmanim.plag (Friday row, then Saturday)
//                       NOTE: column is named "plag" in daily_zmanim — same concept, different name.
//   mincha_a          : shabbos_zmanim.mincha_a          (no astronomical equivalent)
//   mincha_erev_shabbos : shabbos_zmanim.mincha_erev_shabbos (no astronomical equivalent)
//   shacharit         : shabbos_zmanim.shacharit         (no astronomical equivalent)
//   mincha_shabbos    : shabbos_zmanim.mincha_shabbos    (no astronomical equivalent)
//   maariv            : shabbos_zmanim.maariv            (no astronomical equivalent)
//
// Astronomical-only (no equivalent in shabbos_zmanim — MyZmanim is the
// only source by design):
//   sunset (shkia), sunrise, shema_ma, shema_gra
//
// mincha_ketana isn't in either table (MyZmanim's export didn't include it),
// so we compute it from sunrise + sunset using the proportional/GRA hour:
//     halachic_hour = (sunset - sunrise) / 12
//     mincha_ketana = sunset - 2.5 * halachic_hour
// This matches Hebcal's value to the minute for Jackson, NJ.

const KIOSK_TZ = 'America/New_York';

function ymd(d) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: KIOSK_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(d);
}

// Find this week's Shabbos (upcoming Saturday, or today if Saturday).
function upcomingShabbos(base) {
    const now = base || new Date();
    const dowFmt = new Intl.DateTimeFormat('en-US', { timeZone: KIOSK_TZ, weekday: 'short' });
    const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const dow = dowMap[dowFmt.format(now)];
    const daysUntil = dow === 6 ? 0 : ((6 - dow + 7) % 7);
    return ymd(new Date(now.getTime() + daysUntil * 86400000));
}

// Parse "4:36 AM" / "7:46 PM" / "12:55 PM" into minutes-from-midnight.
// Returns null if the input doesn't parse.
function parseClockToMin(s) {
    if (!s || typeof s !== 'string') return null;
    const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(s.trim());
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    const ampm = m[3] ? m[3].toUpperCase() : null;
    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;
    return h * 60 + min;
}

// Format minutes-from-midnight back to "H:MM" (12h, no AM/PM — matches poster style).
function fmtHMM(totalMin) {
    if (totalMin == null || !isFinite(totalMin)) return null;
    const t = Math.round(totalMin);
    let h = Math.floor(t / 60) % 24;
    const m = t % 60;
    if (h === 0) h = 12;
    else if (h > 12) h -= 12;
    return h + ':' + String(m).padStart(2, '0');
}

// Strip AM/PM from a MyZmanim time string so the poster shows "7:46" not "7:46 PM".
function clockNoAmPm(s) {
    if (!s) return null;
    const m = /^(\d{1,2}:\d{2})/.exec(String(s).trim());
    return m ? m[1] : s;
}

// Mincha ketana via GRA proportional hours.
function computeMinchaKetana(sunriseStr, sunsetStr) {
    const rise = parseClockToMin(sunriseStr);
    const set = parseClockToMin(sunsetStr);
    if (rise == null || set == null || set <= rise) return null;
    const hh = (set - rise) / 12;
    return fmtHMM(set - 2.5 * hh);
}

module.exports = async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!process.env.DATABASE_URL) return res.status(500).json({ error: 'DATABASE_URL not set' });

    try {
        const shabbosStr = upcomingShabbos();
        const sql = neon(process.env.DATABASE_URL);

        // Shul-specific row for this Shabbos. Fall back to the next populated
        // Shabbos so the poster doesn't go blank if the gabbai hasn't entered
        // this week's row yet.
        let shabbosRow = null;
        try {
            const rows = await sql`
                SELECT shabbos_date, parsha, candle_lighting, mincha_a, mincha_erev_shabbos,
                       plag_hamincha, shacharit, mincha_shabbos, maariv,
                       shkia_friday, shkia_shabbos, sof_zman_krias_shema,
                       halacha_shiur, pirkei_avos, kabbalas_shabbos
                FROM shabbos_zmanim
                WHERE shabbos_date = ${shabbosStr}::date
                LIMIT 1
            `;
            if (rows.length) {
                shabbosRow = rows[0];
            } else {
                const next = await sql`
                    SELECT shabbos_date, parsha, candle_lighting, mincha_a, mincha_erev_shabbos,
                           plag_hamincha, shacharit, mincha_shabbos, maariv,
                           shkia_friday, shkia_shabbos, sof_zman_krias_shema,
                           halacha_shiur, pirkei_avos, kabbalas_shabbos
                    FROM shabbos_zmanim
                    WHERE shabbos_date >= ${shabbosStr}::date
                    ORDER BY shabbos_date ASC
                    LIMIT 1
                `;
                if (next.length) shabbosRow = next[0];
            }
        } catch (err) {
            console.error('shabbos_zmanim read failed:', err);
        }

        // Daily astronomical zmanim for the SAME date as shabbosRow (so they
        // agree even when shabbosRow came from the fallback).
        const dbDate = shabbosRow && shabbosRow.shabbos_date;
        const targetDate = dbDate instanceof Date
            ? dbDate.toISOString().slice(0, 10)
            : (dbDate || shabbosStr);

        let dailyRow = null;
        let fridayRow = null;
        try {
            const rows = await sql`
                SELECT civil_date, sunrise, shema_ma, shema_gra, plag, sunset,
                       parsha_hebrew, parsha_english, candle_lighting, tzes72fix
                FROM daily_zmanim
                WHERE civil_date IN (${targetDate}::date, ${targetDate}::date - INTERVAL '1 day')
            `;
            rows.forEach(r => {
                const cd = r.civil_date instanceof Date
                    ? r.civil_date.toISOString().slice(0, 10)
                    : String(r.civil_date).slice(0, 10);
                if (cd === targetDate) dailyRow = r;
                else fridayRow = r;
            });
        } catch (err) {
            console.error('daily_zmanim read failed:', err);
        }

        // Build output. shabbos_zmanim is canonical; daily_zmanim is used
        // only when the canonical row is missing or has the field empty.
        // Helper: prefer truthy strings (after trim) — treats "" the same as null.
        const pick = (...vals) => {
            for (const v of vals) {
                if (v != null && String(v).trim() !== '') return v;
            }
            return null;
        };

        // Parsha — exposed as three keys so the frontend can pick by language.
        // parashaDb is the gabbai's entry (canonical, usually Hebrew here).
        // parashaHebrew / parashaEnglish are MyZmanim's split fields, used
        // only when the gabbai hasn't entered a parsha.
        // NOTE: the frontend page reads `parashaDb` / `parashaHebrew` (spelled
        // with the extra 'a') so match those exact key names here.
        const parashaDb = pick(shabbosRow && shabbosRow.parsha) || '';
        const parashaHebrew = pick(dailyRow && dailyRow.parsha_hebrew) || '';
        const parashaEnglish = pick(dailyRow && dailyRow.parsha_english) || '';

        // Candle lighting — gabbai's shabbos_zmanim.candle_lighting is
        // canonical; fall back to MyZmanim's Friday daily_zmanim.candle_lighting
        // only when the gabbai's value is missing.
        const candles = clockNoAmPm(pick(
            shabbosRow && shabbosRow.candle_lighting,
            fridayRow && fridayRow.candle_lighting
        ));

        // Plag — gabbai-entered plag_hamincha is canonical (the gabbai may
        // use a different opinion than MyZmanim). Fall back to MyZmanim's
        // Friday plag, then Saturday's, only when the gabbai hasn't filled it.
        // Column-name mismatch: shabbos_zmanim.plag_hamincha vs daily_zmanim.plag.
        const plag = clockNoAmPm(pick(
            shabbosRow && shabbosRow.plag_hamincha,
            fridayRow && fridayRow.plag,
            dailyRow && dailyRow.plag
        ));

        // Shkia + Sof Z'man Krias Shema — gabbai-entered shabbos_zmanim
        // values are canonical so the Copy-as-Text SMS reflects exactly
        // what the gabbai wants posted. daily_zmanim (MyZmanim) is the
        // fallback when the gabbai hasn't filled the field.
        //
        // sof_zman_krias_shema is a single text column carrying the
        // gabbai's preferred format (e.g. "8:54/9:30" for MGA/GRA, or
        // a single time). When empty we synthesize MGA/GRA from
        // daily_zmanim so older rows keep working.
        const shkiaFriday = clockNoAmPm(pick(
            shabbosRow && shabbosRow.shkia_friday,
            fridayRow && fridayRow.sunset
        ));
        const shkia = clockNoAmPm(pick(
            shabbosRow && shabbosRow.shkia_shabbos,
            dailyRow && dailyRow.sunset
        ));
        const sofZmanKriasShema = pick(shabbosRow && shabbosRow.sof_zman_krias_shema);
        const shemaMa = clockNoAmPm(pick(dailyRow && dailyRow.shema_ma));
        const shemaGra = clockNoAmPm(pick(dailyRow && dailyRow.shema_gra));
        const minchaKetana = dailyRow
            ? computeMinchaKetana(dailyRow.sunrise, dailyRow.sunset)
            : null;

        // Manifest (screen_data.data.zmanim) carries kids-learning times + the
        // rav-shiur toggles that the admin edits via the kiosk backend.
        let manifestZmanim = {};
        try {
            const mrow = await sql`SELECT data FROM screen_data WHERE id = 1 LIMIT 1`;
            manifestZmanim = ((mrow[0] && mrow[0].data) || {}).zmanim || {};
        } catch (err) {
            console.error('screen_data read failed:', err);
        }

        // Optional free-text line printed at the bottom of the poster. Lives in
        // its own table (api/poster-note) so a full screen_data save can't
        // clobber it. Non-fatal if the table doesn't exist yet — older
        // deployments just render no note.
        let posterNote = '';
        try {
            const pnRows = await sql`SELECT note FROM poster_note WHERE id = 1 LIMIT 1`;
            posterNote = (pnRows[0] && pnRows[0].note) || '';
        } catch (err) {
            console.error('poster_note read failed:', err);
        }

        // Shiur time helpers:
        //   halacha shiur  = Shabbos Mincha - 20 min
        //   mishlei        = Maariv - 15 min, rounded to nearest 5
        // Matches the admin copy: "20 min before Mincha" / "~15 min before Maariv
        // rounded to nearest 5". Pull the source times from shabbosRow.
        function minusMinutes(timeStr, deltaMin, roundToNearest = null) {
            const t = parseClockToMin(timeStr);
            if (t == null) return null;
            let out = t - deltaMin;
            if (roundToNearest) out = Math.round(out / roundToNearest) * roundToNearest;
            return fmtHMM(out);
        }
        const minchaShabbosRaw = shabbosRow ? (shabbosRow.mincha_shabbos || null) : null;
        const maarivRaw = shabbosRow ? (shabbosRow.maariv || null) : null;
        // Halacha Shiur + Mishlei resolution (same rule as the kiosk + SMS):
        //   - toggle OFF → null; row is omitted everywhere.
        //   - toggle ON  → shabbos_zmanim.halacha_shiur / pirkei_avos when
        //     filled, else computed from mincha_shabbos − 20m / maariv − 15m (round 5).
        // Toggles hold the Shabbos date they were switched on for, so they
        // expire on their own after that week (see api/get-data.js).
        const halachaOn = manifestZmanim.shabbosShiurMincha === shabbosStr;
        const mishleiOn = manifestZmanim.shabbosShiurMaariv === shabbosStr;
        const halachaManual = pick(shabbosRow && shabbosRow.halacha_shiur);
        const mishleiManual = pick(shabbosRow && shabbosRow.pirkei_avos);
        const halachaShiurTime = halachaOn
            ? clockNoAmPm(halachaManual || minusMinutes(minchaShabbosRaw, 20))
            : null;
        const mishleiTime = mishleiOn
            ? clockNoAmPm(mishleiManual || minusMinutes(maarivRaw, 15, 5))
            : null;

        // Kids learning times (entered as free text in the admin, e.g. "4:30 PM").
        // Each is gated by its backend toggle (showPirchei / showAvosUbanim), same as the kiosk.
        const pircheiTime = manifestZmanim.showPirchei === true
            ? clockNoAmPm((manifestZmanim.pircheiTime || '').trim()) : null;
        // Avos uBanim: admin override if typed, else 6:30, unless Shabbos tzeis
        // (72 min) is after 6:00: then tzeis + 30, rounded to the nearest 5
        // (6:01 → 6:31 → 6:30; 6:10 → 6:40). Same rule as api/get-data.js.
        const tzeis72 = parseClockToMin(dailyRow && dailyRow.tzes72fix);
        const avosUbanimAuto = tzeis72 != null
            ? fmtHMM(Math.max(18 * 60 + 30, Math.round((tzeis72 + 30) / 5) * 5))
            : null;
        const avosUbanimTime = manifestZmanim.showAvosUbanim === true
            ? (clockNoAmPm((manifestZmanim.avosUbanimTime || '').trim()) || avosUbanimAuto) : null;

        // Friday night Seder Limud: candles + 3½ hours, rounded leaning toward the
        // hour (within 12 min → hour, within 8 min of :30 → half hour, else :15/:45).
        // Winter only — Fridays when New York is on standard time (EST), from the
        // November clock change to the March one. Same rule as api/get-data.js.
        // Toggle defaults ON; only an explicit `false` hides it.
        let fridaySederAuto = null;
        const friDate = new Date(new Date(targetDate + 'T12:00:00Z').getTime() - 86400000);
        const friTz = new Intl.DateTimeFormat('en-US', { timeZone: KIOSK_TZ, timeZoneName: 'short' })
            .formatToParts(friDate).find(p => p.type === 'timeZoneName');
        let candleMin = parseClockToMin(candles);
        if (candleMin != null && candleMin < 12 * 60) candleMin += 12 * 60; // bare "4:31" is PM
        if (friTz && friTz.value === 'EST' && candleMin != null) {
            const t = candleMin + 210;
            const mm = t % 60, base = t - mm;
            fridaySederAuto = fmtHMM(mm <= 12 ? base : mm >= 48 ? base + 60
                : (mm >= 22 && mm <= 38) ? base + 30 : mm < 22 ? base + 15 : base + 45);
        }
        const fridaySederTime = manifestZmanim.showSederLimud !== false ? fridaySederAuto : null;

        return res.json({
            ok: true,
            date: targetDate,
            zmanim: {
                // Shul-specific (shabbos_zmanim is canonical; candles falls
                // back to daily_zmanim Friday row only when missing).
                parashaDb,
                parashaHebrew,
                parashaEnglish,
                // Special Shabbos name (מברכים, שקלים, נחמו…) for the poster title.
                shabbosSpecial: shabbosSpecial(targetDate, parashaDb || parashaHebrew || parashaEnglish),
                candles,
                minchaErevShabbosA: clockNoAmPm(pick(shabbosRow && shabbosRow.mincha_a)),
                minchaErevShabbos: pick(shabbosRow && shabbosRow.mincha_erev_shabbos),
                // Separate Kabbalas Shabbos time (only weeks the gabbai sets one).
                kabbalasShabbos: clockNoAmPm(pick(shabbosRow && shabbosRow.kabbalas_shabbos)),
                shacharis: pick(shabbosRow && shabbosRow.shacharit),
                minchaShabbos: pick(shabbosRow && shabbosRow.mincha_shabbos),
                maariv: pick(shabbosRow && shabbosRow.maariv),
                // Mostly astronomical — shkia + Sof Z'K Shma now prefer
                // gabbai-entered shabbos_zmanim values, falling back to
                // daily_zmanim only when the gabbai's row is empty.
                plag,
                shkia,
                shkiaFriday,
                shemaMa,
                shemaGra,
                sofZmanKriasShema,
                minchaKetana,
                // Kids learning (admin free-text in screen_data.zmanim)
                pircheiTime: pircheiTime || null,
                avosUbanimTime: avosUbanimTime || null,
                // Ungated auto time, so the admin's Copy-as-Text can use it the
                // moment the toggle is ticked (before Save).
                avosUbanimAuto: avosUbanimAuto || null,
                // Friday night Seder Limud (toggle-gated) + the ungated winter-only
                // auto time for the admin's Copy-as-Text before Save.
                fridaySederTime: fridaySederTime || null,
                fridaySederAuto: fridaySederAuto || null,
                // Free-text poster footer line (api/poster-note). The PDF
                // renderer draws this inside the cream panel above the address.
                scheduleNote: posterNote || null,
                // Rav shiurim (driven by admin toggles, time computed from Mincha/Maariv).
                // Each is null when the toggle is off — frontend uses that to omit the row.
                shiurim: [
                    halachaShiurTime && {
                        label: 'שיעור הלכה',
                        time: halachaShiurTime
                    },
                    mishleiTime && {
                        label: 'משלי',
                        time: mishleiTime
                    }
                ].filter(Boolean)
            },
            sources: {
                shabbos_zmanim_found: !!shabbosRow,
                daily_zmanim_found: !!dailyRow,
                manifest_found: Object.keys(manifestZmanim).length > 0
            }
        });
    } catch (err) {
        console.error('weekly-schedule error:', err);
        return res.status(500).json({ error: String((err && err.message) || err) });
    }
};
