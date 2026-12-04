const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const TEMPLATE_PATH = path.join(__dirname, '..', 'weekly-schedule', 'template.pdf');
const BODY_FONT_PATH = path.join(__dirname, '..', 'weekly-schedule', 'fonts', 'DavidLibre-Regular.ttf');
const TIME_FONT_PATH = path.join(__dirname, '..', 'weekly-schedule', 'fonts', 'DavidLibre-Medium.ttf');
const TITLE_FONT_PATH = path.join(__dirname, '..', 'weekly-schedule', 'fonts', 'DavidLibre-Bold.ttf');
const INK = rgb(0.08, 0.13, 0.29);
const PARSHA_PREFIX = '\u05e4\u05e8\u05e9\u05ea';

// Strip AM/PM but preserve compound times (e.g. MGA/GRA "8:54/9:30") so the
// PDF shows whatever the gabbai entered, exactly like Copy-as-Text does.
function clockText(s) {
    if (!s) return null;
    const cleaned = String(s).trim().replace(/\s*(AM|PM)\b/gi, '').replace(/\s+/g, ' ').trim();
    return cleaned || null;
}

function normalizeHebrewWording(s) {
    return String(s || '')
        .replace(/בחוקתי/g, 'בחוקותי')
        .replace(/בחקתי/g, 'בחוקותי');
}

function formatParshaTitle(parshaName) {
    const clean = normalizeHebrewWording(parshaName).trim().replace(/^פרשת\s+/, '');
    return clean ? `${PARSHA_PREFIX} ${clean}` : '\u05e9\u05d1\u05ea \u05e7\u05d5\u05d3\u05e9';
}

function visualRtl(s) {
    return String(s || '');
}

function textWidth(font, text, size) {
    return font.widthOfTextAtSize(String(text || ''), size);
}

function drawTextLayer(page, text, x, y, size, font, options = {}) {
    const color = options.color || INK;
    page.drawText(text, {
        x,
        y,
        size,
        font,
        color,
    });
}

function drawRtl(page, font, text, xRight, y, size, options = {}) {
    const visual = visualRtl(text);
    const width = textWidth(font, visual, size);
    drawTextLayer(page, visual, xRight - width, y, size, font, options);
    return width;
}

function drawCenteredRtl(page, font, text, centerX, y, size, maxWidth, options = {}) {
    const minSize = options.minSize || 10;
    let finalSize = size;
    let visual = visualRtl(text);
    while (maxWidth && finalSize > minSize && textWidth(font, visual, finalSize) > maxWidth) {
        finalSize -= 1;
    }
    // Last resort: if it still overflows at the smallest allowed size, clip with
    // an ellipsis so the line can never spill past maxWidth (the in-border width).
    if (maxWidth && options.truncate && textWidth(font, visual, finalSize) > maxWidth) {
        while (visual.length > 1 && textWidth(font, visual + '…', finalSize) > maxWidth) {
            visual = visual.slice(0, -1);
        }
        visual = visual.replace(/\s+$/, '') + '…';
    }
    drawTextLayer(page, visual, centerX - textWidth(font, visual, finalSize) / 2, y, finalSize, font, options);
    return finalSize;
}

function drawHeadline(page, font, parshaName, width, height, special) {
    const title = formatParshaTitle(parshaName) + (special ? ' - ' + special : '');
    drawCenteredRtl(page, font, title, width / 2, height * 0.681, 42, width * 0.66);
}

function drawDots(page, x1, x2, y) {
    if (x2 <= x1) return;
    for (let x = x1; x <= x2; x += 5.6) {
        page.drawCircle({ x, y, size: 0.78, color: INK, opacity: 0.42 });
    }
}

// Friday afternoon clock ("3:13", "4:13 PM") → minutes after noon, for ordering.
// Bare times are afternoon; returns null when it doesn't parse.
function fridayMinutes(s) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '').trim());
    return m ? (parseInt(m[1], 10) % 12) * 60 + parseInt(m[2], 10) : null;
}

function buildRows(z) {
    const minchaA = z.minchaErevShabbosA || null;
    const minchaB = z.minchaErevShabbos || null;
    // Plag HaMincha intentionally left off the poster (still on the kiosk).
    const minchaRows = [
        minchaA ? { label: 'מנחה א׳', time: minchaA } : null,
        minchaA
            ? { label: 'מנחה ב׳', time: minchaB || '—' }
            : { label: 'מנחה', time: minchaB || '—' },
    ].filter(Boolean);
    const candleRow = { label: 'הדלקת נרות', time: z.candles };
    // Early Friday Mincha (before candle lighting, e.g. Chanukah 3:13 vs candles
    // 4:13): list Mincha above candle lighting, bold and underlined, so nobody misses it.
    const candleMin = fridayMinutes(z.candles);
    const firstMinchaMin = fridayMinutes(minchaA || minchaB);
    const earlyMincha = candleMin != null && firstMinchaMin != null && firstMinchaMin < candleMin;
    if (earlyMincha) minchaRows.forEach(r => { r.bold = true; r.underline = true; });
    const fridayRows = [
        ...(earlyMincha ? [...minchaRows, candleRow] : [candleRow, ...minchaRows]),
        // Separate Kabbalas Shabbos time — only weeks the gabbai sets one.
        z.kabbalasShabbos ? { label: 'קבלת שבת', time: z.kabbalasShabbos } : null,
        { label: 'שקיעה', time: z.shkiaFriday || z.shkia },
        // Friday night Seder Limud (winter only, toggle-gated in api/weekly-schedule),
        // set off from shkiya by a small break.
        z.fridaySederTime ? { label: 'סדר לימוד', time: z.fridaySederTime, smallGap: true } : null,
    ].filter(Boolean);

    const shiurMap = {};
    (Array.isArray(z.shiurim) ? z.shiurim : []).forEach(s => { shiurMap[s.label] = s.time; });
    // Mirror Copy-as-Text exactly (weekly-schedule/index.html buildScheduleText):
    //   sofZmanKriasShema is the source of truth when set; otherwise synthesize
    //   MGA/GRA from daily_zmanim with `/` separator (no spaces) to match SMS.
    const krishemaTime = z.sofZmanKriasShema
        || ((z.shemaMa && z.shemaGra) ? (z.shemaMa + '/' + z.shemaGra) : (z.shemaGra || z.shemaMa || null));
    const shabbosRows = [
        { label: 'שחרית', time: z.shacharis },
        krishemaTime ? { label: 'סוף זמן ק״ש', time: krishemaTime } : null,
        shiurMap['שיעור הלכה'] ? { label: 'שיעור הלכה', time: shiurMap['שיעור הלכה'] } : null,
        { label: 'מנחה', time: z.minchaShabbos },
        { label: 'שקיעה', time: z.shkia },
        shiurMap['משלי'] ? { label: 'משלי', time: shiurMap['משלי'] } : null,
        { label: 'מעריב', time: z.maariv },
    ].filter(Boolean);

    const kidsRows = [];
    if (z.pircheiTime) kidsRows.push({ label: 'פרחי', time: z.pircheiTime });
    if (z.avosUbanimTime) kidsRows.push({ label: 'אבות ובנים', time: z.avosUbanimTime });

    return { fridayRows, shabbosRows, kidsRows };
}

function drawRow(page, fonts, row, y, metrics) {
    const time = clockText(row.time) || '—';
    // row.bold (early Friday Mincha) draws label and time in the bold title font.
    const labelFont = row.bold ? fonts.bold : fonts.body;
    const timeFont = row.bold ? fonts.bold : fonts.time;
    const labelVisual = visualRtl(row.label);
    const labelWidth = textWidth(labelFont, labelVisual, metrics.rowSize);
    const labelLeft = metrics.rowRight - labelWidth;

    // Shrink a long time (e.g. MGA/GRA "9:22/10:03") so it can't run into its label.
    const maxTimeWidth = labelLeft - 18 - metrics.rowLeft;
    let timeSize = metrics.rowSize;
    while (timeSize > 14 && textWidth(timeFont, time, timeSize) > maxTimeWidth) timeSize -= 1;
    const timeWidth = textWidth(timeFont, time, timeSize);
    drawTextLayer(page, time, metrics.rowLeft, y, timeSize, timeFont);

    drawDots(page, metrics.rowLeft + timeWidth + 12, labelLeft - 14, y + metrics.rowSize * 0.20);
    drawTextLayer(page, labelVisual, labelLeft, y, metrics.rowSize, labelFont);

    // row.underline (early Friday Mincha): a rule under the time and under the label.
    if (row.underline) {
        const uy = y - metrics.rowSize * 0.14;
        const thickness = Math.max(1.2, metrics.rowSize * 0.06);
        page.drawLine({ start: { x: metrics.rowLeft, y: uy }, end: { x: metrics.rowLeft + timeWidth, y: uy }, thickness, color: INK });
        page.drawLine({ start: { x: labelLeft, y: uy }, end: { x: labelLeft + labelWidth, y: uy }, thickness, color: INK });
    }
}

async function renderSchedulePdf(payload) {
    const z = payload.zmanim || {};
    const templateBytes = fs.readFileSync(TEMPLATE_PATH);
    const bodyFontBytes = fs.readFileSync(BODY_FONT_PATH);
    const timeFontBytes = fs.readFileSync(TIME_FONT_PATH);
    const titleFontBytes = fs.readFileSync(TITLE_FONT_PATH);
    const pdfDoc = await PDFDocument.load(templateBytes);
    pdfDoc.registerFontkit(fontkit);
    const bodyFont = await pdfDoc.embedFont(bodyFontBytes, { subset: true });
    const timeFont = await pdfDoc.embedFont(timeFontBytes, { subset: true });
    const titleFont = await pdfDoc.embedFont(titleFontBytes, { subset: true });
    const page = pdfDoc.getPages()[0];
    const { width, height } = page.getSize();

    const parshaName = normalizeHebrewWording(z.parashaDb || z.parashaHebrew || '');
    drawHeadline(page, titleFont, parshaName, width, height, z.shabbosSpecial);

    const { fridayRows, shabbosRows, kidsRows } = buildRows(z);
    const totalRows = fridayRows.length + shabbosRows.length + kidsRows.length;
    const dense = totalRows >= 12;
    // rowLeft/rowRight bracket the time + dot-leader + Hebrew label horizontally.
    // Tightening that bracket pulls the time and the label visually toward each
    // other so the row doesn't read as two columns floating across the page.
    const metrics = {
        rowSize: dense ? 24 : 28,
        lineHeight: dense ? 26.5 : 32,
        rowLeft: width * 0.285,
        rowRight: width * 0.710,
    };

    const groups = [fridayRows, shabbosRows];
    if (kidsRows.length) groups.push(kidsRows);
    // topY is the baseline of the first zman; lower it to open up space
    // between the divider line under the parsha title and the first row.
    // bottomY is dropped too so inter-group gaps stay larger than intra-group
    // line spacing (the cream panel has empty room above the address footer).
    const topY = height * 0.610;
    const bottomY = height * 0.130;
    // A row flagged smallGap gets a little extra space above it (a "small break"
    // inside its group, much smaller than the gap between groups).
    const smallGap = metrics.lineHeight * 0.4;
    const groupHeights = groups.map(rows =>
        rows.length * metrics.lineHeight + rows.filter(r => r.smallGap).length * smallGap);
    const used = groupHeights.reduce((a, b) => a + b, 0);
    // Gap between groups fills the panel, but is capped so a short week doesn't
    // open a huge hole between Friday and Shabbos; any leftover space is split
    // above and below so the block stays centered in the panel.
    const maxBetween = metrics.lineHeight * 1.5;
    const between = groups.length > 1
        ? Math.min(maxBetween, Math.max(16, (topY - bottomY - used) / (groups.length - 1)))
        : 0;
    const blockHeight = used + between * (groups.length - 1);
    const slack = Math.max(0, (topY - bottomY) - blockHeight);

    let y = topY - slack / 2;
    const fonts = { body: bodyFont, time: timeFont, bold: titleFont };
    groups.forEach((rows, groupIndex) => {
        rows.forEach(row => {
            if (row.smallGap) y -= smallGap;
            drawRow(page, fonts, row, y, metrics);
            y -= metrics.lineHeight;
        });
        if (groupIndex < groups.length - 1) y -= between;
    });

    // Optional free-text line the gabbai enters in the backend (stored via
    // api/poster-note, surfaced as zmanim.scheduleNote). Centered inside the
    // cream panel, above the address footer. drawCenteredRtl auto-shrinks to
    // fit width; the source caps the length so it never bottoms out. maxWidth
    // matches the headline's in-border width so the line clears the border art.
    const note = (z.scheduleNote || '').trim();
    if (note) {
        drawCenteredRtl(page, bodyFont, note, width / 2, height * 0.115, 13, width * 0.66, {
            color: rgb(0.40, 0.44, 0.54),
            minSize: 8,
            truncate: true,
        });
    }

    return pdfDoc.save();
}

module.exports = async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    try {
        const proto = req.headers['x-forwarded-proto'] || 'https';
        const host = req.headers.host;
        if (!host) throw new Error('Missing host header');
        const dataRes = await fetch(`${proto}://${host}/api/weekly-schedule`, { cache: 'no-store' });
        const data = await dataRes.json();
        if (!dataRes.ok || !data.ok) throw new Error(data.error || 'Could not load weekly schedule');

        const pdfBytes = await renderSchedulePdf(data);
        const disposition = req.query && req.query.inline ? 'inline' : 'attachment';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="bmj21-schedule-${data.date || new Date().toISOString().slice(0, 10)}.pdf"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(Buffer.from(pdfBytes));
    } catch (err) {
        console.error('weekly-schedule-pdf error:', err);
        return res.status(500).json({ error: String((err && err.message) || err) });
    }
};

module.exports._renderSchedulePdf = renderSchedulePdf;
