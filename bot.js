const TelegramBot = require('node-telegram-bot-api');
const { chromium } = require('playwright');

// ከ Render Environment Variables የሚመጡ ቁልፎች
const BOT_TOKEN = process.env.BOT_TOKEN;
const GEMINI_KEYS = (process.env.GEMINI_KEYS || "").split(",").map(k => k.trim()).filter(Boolean);
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

if (!BOT_TOKEN) {
    console.error("BOT_TOKEN አልተገኘም!");
    process.exit(1);
}

const bot = new TelegramBot(BOT_TOKEN, { polling: true });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cleanText = (s) => String(s).replace(/^[a-z]\.\s*/i, "").replace(/\s+/g, " ").trim().toLowerCase();

let keyIndex = 0;
async function askGemini(promptText) {
    if (GEMINI_KEYS.length === 0) throw new Error("GEMINI_KEYS አልገባም!");
    for (let attempt = 0; attempt < 8; attempt++) {
        const apiKey = GEMINI_KEYS[keyIndex % GEMINI_KEYS.length];
        keyIndex++;
        try {
            const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: promptText }] }],
                    generationConfig: { responseMimeType: "application/json", temperature: 0.1 }
                })
            });
            const data = await res.json();
            if (data.error) throw new Error(data.error.message);
            const rawText = data.candidates[0].content.parts[0].text;
            const match = rawText.match(/\[.*\]/s);
            if (!match) throw new Error("Incomplete JSON");
            return JSON.parse(match[0]);
        } catch (err) {
            await sleep(3000);
        }
    }
    throw new Error("Gemini AI መልስ መስጠት አልቻለም።");
}

// የተጠቃሚዎች ሁኔታ
const activeJobs = new Set();

bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    bot.sendMessage(chatId,
        "🤖 *እንኳን ወደ Digital Amhara Auto-Completer Bot በደህና መጣህ!*\n\n" +
        "ኮርሱን ለማስጀመር የሚከተለውን መልዕክት ላክልኝ፦\n" +
        "`/run ዩዘርኔም ፓስወርድ ኮርስ_ሊንክ`\n\n" +
        "ለምሳሌ፦\n" +
        "`/run abebe123 MyPass12 https://digitalamhara.et/dl/course/view.php?id=2`",
        { parse_mode: "Markdown" }
    );
});

bot.onText(/\/run (.+) (.+) (.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const username = match[1].trim();
    const password = match[2].trim();
    const courseUrl = match[3].trim();

    if (activeJobs.has(chatId)) {
        bot.sendMessage(chatId, "⏳ አሁንም እየሰራ ያለ ኮርስ አለህ። እባክህ እስኪያልቅ ጠብቅ።");
        return;
    }

    activeJobs.add(chatId);
    bot.sendMessage(chatId, `🚀 ስራ ተጀምሯል!\n👤 ተጠቃሚ፦ ${username}\n🔗 ኮርስ፦ ${courseUrl}\n\nስራህን በነፃነት ስራ፤ ሲያልቅ እና ሰርተፍኬት ሲከፈት እዚህ እልክልሃለሁ!`);

    let browser;
    try {
        browser = await chromium.launch({ headless: true });
        const context = await browser.newContext({ acceptDownloads: true });
        const page = await context.newPage();
        page.setDefaultTimeout(35000);

        // 1. Login
        await page.goto("https://digitalamhara.et/dl/login/index.php", { waitUntil: "domcontentloaded" });
        await page.fill("#username", username);
        await page.fill("#password", password);
        await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded" }),
            page.click("#loginbtn")
        ]);

        if (page.url().includes("login/index.php")) {
            throw new Error("ዩዘርኔም ወይም ፓስወርድ ተሳስቷል!");
        }
        bot.sendMessage(chatId, "✅ በተሳካ ሁኔታ ገብቻለሁ (Login)። ትምህርቶችን እየፈተሽኩ ነው...");

        // 2. ዋናው የኮርስ ዙር (Course Loop)
        for (let step = 0; step < 120; step++) {
            await page.goto(courseUrl, { waitUntil: "domcontentloaded" });
            await sleep(1500);

            // 500/502 Error Check
            const title = await page.title();
            if (/500|502|503|504/.test(title)) {
                await sleep(10000);
                continue;
            }

            // "Mark as done" ቁልፎችን መጫን
            const doneBtns = await page.locator("button[data-action='toggle-manual-completion']").all();
            for (const btn of doneBtns) {
                const txt = (await btn.innerText()).toLowerCase();
                if (txt.includes("mark as done")) {
                    await btn.click();
                    await sleep(500);
                }
            }

            // ያልተጠናቀቀ ሊንክ መፈለግ (ከላይ ወደ ታች)
            const nextItem = await page.evaluate(() => {
                const activities = document.querySelectorAll("li.activity:not(.dimmed)");
                for (let act of activities) {
                    const txt = act.innerText.toLowerCase();
                    const isRestricted = act.querySelector(".availabilityinfo, .isrestricted") || txt.includes("not available unless");
                    const isDone = (txt.includes("done") && !txt.includes("mark as done")) ||
                                   act.querySelector(".badge-success, .btn-success, .completion-complete") !== null;
                    const link = act.querySelector("a.aalink, a[href*='/mod/']");
                    if (link && !isDone && !isRestricted) {
                        return { href: link.href, text: link.innerText.trim() };
                    }
                }
                return null;
            });

            if (!nextItem) {
                bot.sendMessage(chatId, "🎉 ሁሉም ክፍት ትምህርቶች እና ፈተናዎች ተጠናቀዋል!");
                break;
            }

            // ሰርተፍኬት ላይ ከደረሰ
            if (nextItem.href.includes("customcert")) {
                bot.sendMessage(chatId, "🏆 *እንኳን ደስ አለህ! ሰርተፍኬቱ ተከፍቷል!* እያወረድኩልህ ነው...", { parse_mode: "Markdown" });
                await page.goto(nextItem.href, { waitUntil: "domcontentloaded" });
                const certBtn = page.locator("a:has-text('View certificate'), button:has-text('View certificate'), a:has-text('Download')").first();
                if (await certBtn.count() > 0) {
                    const [download] = await Promise.all([
                        page.waitForEvent('download', { timeout: 20000 }),
                        certBtn.click()
                    ]);
                    const filePath = `/tmp/certificate_${chatId}.pdf`;
                    await download.saveAs(filePath);
                    await bot.sendDocument(chatId, filePath, { caption: "🎓 ይኸው ሰርተፍኬትህ!" });
                } else {
                    bot.sendMessage(chatId, `ሰርተፍኬቱን በዚህ ሊንክ ገብተህ ማውረድ ትችላለህ፦ ${nextItem.href}`);
                }
                break;
            }

            // ትምህርት ወይም ፈተና መክፈት
            await page.goto(nextItem.href, { waitUntil: "domcontentloaded" });
            await sleep(1200);

            if (nextItem.href.includes("/mod/quiz/")) {
                bot.sendMessage(chatId, `📝 ፈተና እየሰራሁ ነው፦ *${nextItem.text}*`, { parse_mode: "Markdown" });
                await solveQuiz(page);
            } else {
                const doneBtn = page.locator("button[data-action='toggle-manual-completion']").first();
                if (await doneBtn.count() > 0) {
                    const txt = (await doneBtn.innerText()).toLowerCase();
                    if (txt.includes("mark as done")) {
                        await doneBtn.click();
                        await sleep(700);
                    }
                }
            }
        }
    } catch (err) {
        bot.sendMessage(chatId, `❌ ስህተት አጋጥሟል፦ ${err.message}`);
    } finally {
        if (browser) await browser.close();
        activeJobs.delete(chatId);
    }
});

async function solveQuiz(page) {
    const bodyText = (await page.innerText("body")).toLowerCase();
    const attemptBtn = page.locator("button, input[type='submit']").filter({
        hasText: /attempt quiz|continue your attempt|re-attempt quiz/i
    }).first();

    if (await attemptBtn.count() === 0) return;
    await attemptBtn.click();
    await sleep(1000);

    const startModalBtn = page.locator("button, input[type='submit']").filter({ hasText: /start attempt/i }).first();
    if (await startModalBtn.count() > 0) {
        await startModalBtn.click();
        await sleep(1200);
    }

    // የጥያቄ ገጾችን መስራት
    for (let qPage = 0; qPage < 15; qPage++) {
        if (page.url().includes("/mod/quiz/summary.php")) break;
        if (!page.url().includes("/mod/quiz/attempt.php")) break;

        const formText = await page.locator("#responseform").innerText();
        const prompt = "You are an expert Digital Literacy instructor. Solve each Moodle question accurately. Return a JSON array of strings containing the exact answer option text (without 'a.' or 'b.'), in order:\n" + formText;
        const answers = await askGemini(prompt);

        await page.evaluate((ansList) => {
            const clean = (s) => String(s).replace(/^[a-z]\.\s*/i, "").replace(/\s+/g, " ").trim().toLowerCase();
            const questions = document.querySelectorAll(".que");
            questions.forEach((q, idx) => {
                const ans = ansList[idx];
                if (!ans) return;
                const targets = Array.isArray(ans) ? ans.map(clean) : [clean(ans)];
                const rows = q.querySelectorAll(".answer .r0, .answer .r1, .answer > div");
                rows.forEach(row => {
                    const rowTxt = clean(row.innerText);
                    if (rowTxt && targets.some(t => rowTxt === t || rowTxt.includes(t) || t.includes(rowTxt))) {
                        const input = row.querySelector("input[type='radio'], input[type='checkbox']");
                        if (input && !input.checked) input.click();
                    }
                });
            });
        }, answers);

        await sleep(600);
        const nextBtn = page.locator("input[name='next'], button[name='next']").first();
        if (await nextBtn.count() > 0) {
            await Promise.all([
                page.waitForNavigation({ waitUntil: "domcontentloaded" }).catch(() => {}),
                nextBtn.click()
            ]);
            await sleep(800);
        } else {
            break;
        }
    }

    // Submit all and finish
    if (page.url().includes("/mod/quiz/summary.php")) {
        const submitBtn = page.locator("button:has-text('Submit all and finish')").first();
        if (await submitBtn.count() > 0) {
            await submitBtn.click();
            await sleep(700);
            const confirmBtn = page.locator(".modal button:has-text('Submit all and finish'), [role='dialog'] button:has-text('Submit all and finish')").last();
            if (await confirmBtn.count() > 0) {
                await Promise.all([
                    page.waitForNavigation({ waitUntil: "domcontentloaded" }).catch(() => {}),
                    confirmBtn.click()
                    
                ]);
            }
        }
    }
}

console.log("🤖 Digital Amhara Telegram Bot is running...");
// Render Web Service እንዳይዘጋ ቀላል HTTP Port መክፈት
const http = require('http');
const PORT = process.env.PORT || 10000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Digital Amhara Telegram Bot is running!');
}).listen(PORT, () => {
    console.log(`Health check server listening on port ${PORT}`);
});
