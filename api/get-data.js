const { neon } = require('@neondatabase/serverless');
const { shabbosSpecial } = require('../lib/shabbos-special');

module.exports = async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!process.env.DATABASE_URL) return res.status(500).json({ error: 'Server configuration error' });

    try {
        const sql = neon(process.env.DATABASE_URL);

        // Fetch manual screen data
        var rows = await sql`SELECT data FROM screen_data WHERE id = 1`;
        var data = (rows.length > 0 && rows[0].data) ? rows[0].data : {};

        // Dates: today and tomorrow in the kiosk's civil timezone.
        // The kiosk is in Jackson NJ (America/New_York). Using UTC here was a silent bug:
        // between ~8pm and midnight local, UTC is already the next civil day, so `todayStr`
        // returned tomorrow's Hebrew date / sefirah / zmanim as "today".
        var KIOSK_TZ = 'America/New_York';
        var now = new Date();
        var ymdFmt = new Intl.DateTimeFormat('en-CA', {
            timeZone: KIOSK_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
        });
        var todayStr = ymdFmt.format(now); // en-CA gives YYYY-MM-DD
        var tomorrowStr = ymdFmt.format(new Date(now.getTime() + 86400000));

        // ── Shabbos Zmanim ──
        // Find this week's Shabbos (upcoming Saturday, or today if Saturday)
        // Day-of-week must be computed in kiosk tz, not UTC, for the same reason as todayStr.
        var dowFmt = new Intl.DateTimeFormat('en-US', { timeZone: KIOSK_TZ, weekday: 'short' });
        var dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        var dayOfWeek = dowMap[dowFmt.format(now)];
        var daysUntilShabbos = dayOfWeek === 6 ? 0 : ((6 - dayOfWeek + 7) % 7);
        var shabbosStr = ymdFmt.format(new Date(now.getTime() + daysUntilShabbos * 86400000));

        if (data.zmanim) data.zmanim.kabbalasShabbos = null;
        try {
            var zmanimRows = await sql`SELECT * FROM shabbos_zmanim WHERE shabbos_date = ${shabbosStr} LIMIT 1`;
            if (zmanimRows.length === 0) {
                zmanimRows = await sql`SELECT * FROM shabbos_zmanim WHERE shabbos_date >= ${todayStr} ORDER BY shabbos_date ASC LIMIT 1`;
            }
            if (zmanimRows.length > 0) {
                var z = zmanimRows[0];
                if (!data.zmanim) data.zmanim = {};
                // shabbos_zmanim (edited via zmanim-editor.html) is the source of truth.
                // Previously we guarded with `!data.zmanim.X` to let manual overrides win,
                // but backend.html saves its pre-filled form values back into
                // screen_data.data.zmanim, turning last week's auto-populated values into
                // sticky "overrides" — so the card stayed frozen on last week's times after
                // the Sat→Sun rollover. Always prefer the DB row when present.
                if (z.parsha) data.zmanim.parshat = z.parsha;
                if (z.candle_lighting) data.zmanim.candleLighting = z.candle_lighting;
                if (z.plag_hamincha) data.zmanim.plag = z.plag_hamincha;
                if (z.mincha_erev_shabbos) data.zmanim.minchaFriday = z.mincha_erev_shabbos;
                if (z.mincha_a) data.zmanim.minchaFridayA = z.mincha_a;
                if (z.shacharit) data.zmanim.shacharit = z.shacharit;
                if (z.mincha_shabbos) data.zmanim.minchaSaturday = z.mincha_shabbos;
                if (z.maariv) data.zmanim.havdalah = z.maariv;
                // Separate Kabbalas Shabbos time — only weeks the gabbai sets one.
                // Always taken from the row (blank → null) so it can't stick.
                data.zmanim.kabbalasShabbos = z.kabbalas_shabbos || null;
            }
        } catch (e) { console.error('shabbos_zmanim error:', e.message); }

        // ── Weekly shiur toggles (auto-expire) ──
        // The backend stores the Shabbos date a toggle was switched on for, not a
        // plain boolean, so each toggle turns itself off at the Sat→Sun rollover.
        // Resolve to a boolean here so the kiosk and backend just see on/off.
        // A legacy `true` (saved before this change) counts as off.
        if (!data.zmanim) data.zmanim = {};
        data.zmanim.shabbosShiurMincha = data.zmanim.shabbosShiurMincha === shabbosStr;
        data.zmanim.shabbosShiurMaariv = data.zmanim.shabbosShiurMaariv === shabbosStr;

        // ── Daily Zmanim (today + tomorrow for end-of-day countdown rollover) ──
        try {
            var dailyRows = await sql`
                SELECT * FROM daily_zmanim
                WHERE civil_date IN (${todayStr}, ${tomorrowStr})
                ORDER BY civil_date ASC`;
            function rowToDz(d) {
                return {
                    alos72: d.alos72, talis: d.talis, sunrise: d.sunrise,
                    shemaMa: d.shema_ma, shemaGra: d.shema_gra, shachrisGra: d.shachris_gra,
                    midday: d.midday, minchaGedola: d.mincha_gedola, plag: d.plag,
                    sunset: d.sunset, tzes3stars: d.tzes_3stars, tzes72fix: d.tzes72fix,
                    holidayHebrew: d.holiday_hebrew || null,
                    holidayEnglish: d.holiday_english || null,
                    parshaHebrew: d.parsha_hebrew || null,
                    parshaEnglish: d.parsha_english || null,
                    dafYomi: d.daf_yomi || null,
                    candleLighting: d.candle_lighting || null
                };
            }
            dailyRows.forEach(function(d) {
                var key = d.civil_date.toISOString().split('T')[0];
                if (key === todayStr) data.dailyZmanim = rowToDz(d);
                if (key === tomorrowStr) data.dailyZmanimTomorrow = rowToDz(d);
            });
        } catch (e) { console.error('daily_zmanim error:', e.message); }

        // ── Avos uBanim auto time ──
        // 6:30, unless Shabbos tzeis (72 min) is after 6:00: then tzeis + 30, rounded
        // to the nearest 5 (6:01 → 6:31 → 6:30; 6:10 → 6:40). Same rule as api/weekly-schedule.js.
        // Separate key from avosUbanimTime (the admin override) so a backend save
        // never turns the computed value into a sticky override.
        try {
            var tzRows = await sql`SELECT tzes72fix FROM daily_zmanim WHERE civil_date = ${shabbosStr} LIMIT 1`;
            var m = tzRows.length && /^(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(String(tzRows[0].tzes72fix || '').trim());
            if (m) {
                var hr = parseInt(m[1], 10) % 12 + (/pm/i.test(m[3] || 'PM') ? 12 : 0);
                var avosMin = Math.max(18 * 60 + 30, Math.round((hr * 60 + parseInt(m[2], 10) + 30) / 5) * 5);
                var ah = Math.floor(avosMin / 60) % 12 || 12;
                data.zmanim.avosUbanimAuto = ah + ':' + String(avosMin % 60).padStart(2, '0');
            }
        } catch (e) { console.error('avos ubanim tzeis error:', e.message); }

        // ── Friday night Seder Limud ──
        // Candle lighting + 3½ hours, rounded leaning toward the hour (within 12 min
        // → hour, within 8 min of :30 → half hour, else :15/:45). Winter only: shown
        // just on Fridays when New York is on standard time (EST), i.e. from the
        // November clock change until the March one. Same rule as api/weekly-schedule.js.
        // Toggle defaults ON — only an explicit `false` hides it.
        try {
            var friDate = new Date(new Date(shabbosStr + 'T12:00:00Z').getTime() - 86400000);
            var friTz = new Intl.DateTimeFormat('en-US', { timeZone: KIOSK_TZ, timeZoneName: 'short' })
                .formatToParts(friDate).find(function (p) { return p.type === 'timeZoneName'; });
            var cm = /^(\d{1,2}):(\d{2})/.exec(String(data.zmanim.candleLighting || '').trim());
            if (friTz && friTz.value === 'EST' && cm) {
                var sederRaw = (parseInt(cm[1], 10) % 12 + 12) * 60 + parseInt(cm[2], 10) + 210;
                var sederMm = sederRaw % 60, sederBase = sederRaw - sederMm;
                var sederMin = sederMm <= 12 ? sederBase : sederMm >= 48 ? sederBase + 60
                    : (sederMm >= 22 && sederMm <= 38) ? sederBase + 30 : sederMm < 22 ? sederBase + 15 : sederBase + 45;
                data.zmanim.fridaySederTime = (Math.floor(sederMin / 60) % 12 || 12) + ':' + String(sederMin % 60).padStart(2, '0');
            }
        } catch (e) { console.error('friday seder error:', e.message); }
        data.zmanim.showSederLimud = data.zmanim.showSederLimud !== false;

        // ── Special Shabbos name (מברכים, שקלים, נחמו…) for the header ──
        // Own key, never folded into parshat, so a backend save can't make it sticky.
        try {
            data.zmanim.shabbosSpecial = shabbosSpecial(shabbosStr, data.zmanim.parshat);
        } catch (e) { console.error('shabbos special error:', e.message); }

        // ── Hebrew Date (today + tomorrow for shkiyah switching) ──
        try {
            var hebrewRows = await sql`
                SELECT gregorian_date, hebrew_date FROM hebrew_dates
                WHERE gregorian_date IN (${todayStr}, ${tomorrowStr})
                ORDER BY gregorian_date
            `;
            data.hebrewDates = {};
            hebrewRows.forEach(function(r) {
                var dateKey = r.gregorian_date.toISOString().split('T')[0];
                if (dateKey === todayStr) data.hebrewDates.today = r.hebrew_date;
                if (dateKey === tomorrowStr) data.hebrewDates.tomorrow = r.hebrew_date;
            });
            // Backward compat
            if (!data.zmanim) data.zmanim = {};
            data.zmanim.hebrewDate = data.hebrewDates.today;
        } catch (e) { console.error('hebrew_dates error:', e.message); }

        // ── Sefirah (today + tomorrow for shkiyah switching) ──
        try {
            var sefirahRows = await sql`
                SELECT civil_date, omer_day, omer_hebrew FROM sefirah
                WHERE civil_date IN (${todayStr}, ${tomorrowStr})
                ORDER BY civil_date
            `;
            data.sefirah = {};
            sefirahRows.forEach(function(r) {
                var dateKey = r.civil_date.toISOString().split('T')[0];
                if (dateKey === todayStr) {
                    data.sefirah.today = { day: r.omer_day, hebrew: r.omer_hebrew };
                }
                if (dateKey === tomorrowStr) {
                    data.sefirah.tomorrow = { day: r.omer_day, hebrew: r.omer_hebrew };
                }
            });
        } catch (e) { console.error('sefirah error:', e.message); }

        // ── Expire past fliers ──
        // Event-dated fliers auto-disappear after their date passes (in kiosk TZ).
        // Fliers with no eventDate are evergreen and always shown. todayStr is already
        // the kiosk-local YYYY-MM-DD, so string comparison works correctly.
        // Filter all three possible shapes — current saves use data.fliers, but
        // older kiosks reading fresh data might still produce data.announcements +
        // data.communityFliers until they re-deploy.
        function notExpired(f) {
            if (!f || !f.eventDate) return true;
            return String(f.eventDate) >= todayStr;
        }
        if (Array.isArray(data.fliers))          data.fliers          = data.fliers.filter(notExpired);
        if (Array.isArray(data.communityFliers)) data.communityFliers = data.communityFliers.filter(notExpired);
        if (Array.isArray(data.announcements))   data.announcements   = data.announcements.filter(notExpired);

        // ── Remote-reload nonce ──
        // Admin bumps screen_data.data.reloadNonce (via /api/force-reload) to tell all
        // running kiosks to reload and pick up the latest deploy. Pass through as-is.
        if (typeof data.reloadNonce === 'undefined') data.reloadNonce = null;

        // ── Tzeis hachochavim for client-side day-flip ──
        // The halachic day transitions at tzeis (3 stars visible), NOT at shkiyah (sunset).
        // Kiosk uses this to flip Hebrew date + Sefirah to tomorrow's values.
        // We publish both so the client can choose; current client reads tzeisTime.
        data.tzeisTime = (data.dailyZmanim && data.dailyZmanim.tzes3stars) || null;
        data.sunsetTime = (data.dailyZmanim && data.dailyZmanim.sunset) || null;

        // ── Building Campaign pledges (the kiosk drum-rolls) ──
        // Source of truth is the campaign_pledges table, refreshed from the
        // CharityExtra teams CSV via /api/campaign-import — no redeploy needed.
        //   data.pledges = every visible team's goal (all teams)
        //   data.raised  = teams with money in so far (raised > 0)
        // index.html consumes these; if absent (table empty / DB error) it falls
        // back to its baked-in arrays so the screen never goes blank.
        try {
            var pledgeRows = await sql`
                SELECT name, goal, raised FROM campaign_pledges
                WHERE hidden = false ORDER BY name ASC`;
            if (pledgeRows.length > 0) {
                data.pledges = pledgeRows.map(function (r) {
                    return { name: r.name, amount: Number(r.goal) };
                });
                data.raised = pledgeRows
                    .filter(function (r) { return Number(r.raised) > 0; })
                    .map(function (r) { return { name: r.name, amount: Number(r.raised) }; });
            }
        } catch (e) { console.error('campaign_pledges error:', e.message); }

        // ── Building Campaign dedications (kiosk bottom ticker) ──
        // Its own table (like campaign_pledges) so a full screen_data save can't
        // clobber it. Managed via /api/campaign-dedications. If the table doesn't
        // exist yet, the catch leaves data.dedications undefined and the kiosk
        // falls back to its baked-in list.
        try {
            var dedRows = await sql`
                SELECT label FROM campaign_dedications ORDER BY sort_order ASC, id ASC`;
            data.dedications = dedRows.map(function (r) { return r.label; });
        } catch (e) { console.error('campaign_dedications error:', e.message); }

        // ── One-time switch to ותן טל ומטר (5787) ──
        // From Motzaei Shabbos Vayeshev, 5 Dec 2026, shkia 4:31 PM + 50 min = 5:21 PM
        // New York (22:21 UTC), the bottom-left line shows both. Only replaces the
        // exact old text, so a gabbai edit always wins; backend.html loads from this
        // endpoint, so the next admin save after the switch makes it permanent.
        if (data.infoBar && String(data.infoBar.hebrew || '').trim() === 'משיב הרוח ומוריד הגשם'
            && Date.now() >= Date.UTC(2026, 11, 5, 22, 21)) {
            data.infoBar.hebrew = 'משיב הרוח ומוריד הגשם • ותן טל ומטר לברכה';
        }

        res.json(data);
    } catch (err) {
        console.error('get-data error:', err);
        res.status(500).json({ error: 'Internal server error', details: err.message });
    }
};
