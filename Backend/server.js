require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8";
const JWT_SECRET = process.env.JWT_SECRET || "mindcare_secret_key_2026";

app.use(cors());
app.use(express.json({ limit: "2mb" }));

// Phục vụ tĩnh thư mục Frontend
const frontendDir = path.join(__dirname, "..", "Frontend");
app.use(express.static(frontendDir));

// =========================================================================
// KHỞI TẠO CƠ SỞ DỮ LIỆU SQLITE (TÍCH HỢP SẴN TRONG NODE V26)
// =========================================================================
const db = new DatabaseSync(path.join(__dirname, "mindcare.db"));
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nickname TEXT DEFAULT 'Người bạn đồng hành',
    email TEXT UNIQUE,
    password_hash TEXT,
    avatar_emoji TEXT DEFAULT '🌿',
    streak_days INTEGER DEFAULT 1,
    dark_mode INTEGER DEFAULT 0,
    last_active TEXT DEFAULT CURRENT_TIMESTAMP,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS journals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    mood_label TEXT,
    weather_type TEXT,
    weather_emoji TEXT,
    balance_score INTEGER DEFAULT 7,
    tags TEXT DEFAULT '[]',
    note TEXT,
    ai_reflection TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sleep_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    sleep_hours REAL DEFAULT 7.5,
    sleep_quality INTEGER DEFAULT 4,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    completed INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS gratitude_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS kindness_wall (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_alias TEXT DEFAULT 'Người bạn ẩn danh',
    message TEXT NOT NULL,
    hearts_count INTEGER DEFAULT 1,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// Dữ liệu mẫu ban đầu cho Bức tường Tử tế
const kindCount = db.prepare("SELECT COUNT(*) as c FROM kindness_wall").get().c;
if (kindCount === 0) {
  const insKind = db.prepare(
    "INSERT INTO kindness_wall (author_alias, message, hearts_count) VALUES (?, ?, ?)",
  );
  insKind.run(
    "Gió đầu mùa",
    "Hôm nay bạn đã vất vả rồi, tối nay nhớ ăn một bữa thật ngon và ngủ sớm nhé!",
    18,
  );
  insKind.run(
    "Tách trà ấm",
    "Mỗi người đều có một múi giờ nở hoa riêng, đừng vội sốt ruột với hành trình của mình.",
    24,
  );
  insKind.run(
    "Mây lang thang",
    "Chúc ai đang đọc dòng này sẽ có một ngày thật nhẹ nhàng và gặp nhiều niềm vui nhỏ.",
    15,
  );
}

// =========================================================================
// TIỆN ÍCH XÁC THỰC & MÃ HÓA
// =========================================================================
function hashPassword(pw) {
  return crypto
    .createHmac("sha256", JWT_SECRET)
    .update(String(pw))
    .digest("hex");
}

function createToken(userId) {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, ts: Date.now() }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", JWT_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = crypto
    .createHmac("sha256", JWT_SECRET)
    .update(payload)
    .digest("base64url");
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (_) {
    return null;
  }
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const rawToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7)
    : null;
  const decoded = verifyToken(rawToken);
  if (!decoded || !decoded.uid) {
    return res.status(401).json({ error: "Phiên làm việc chưa hợp lệ" });
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(decoded.uid);
  if (!user) return res.status(401).json({ error: "Không tìm thấy tài khoản" });
  req.user = user;
  next();
}

// =========================================================================
// HÀM KẾT NỐI GEMINI 3.8 (CHAT TỰ NHIÊN & VIẾT TRUYỆN - BÁO DÀI 1 TRANG A4)
// =========================================================================
async function callGemini(contents, systemInstruction = "", jsonMode = false) {
  if (!GEMINI_API_KEY) return null;

  const candidateModels = [
    GEMINI_MODEL,
    `${GEMINI_MODEL}-flash`,
    `${GEMINI_MODEL}-pro`,
    "gemini-2.5-flash",
  ].filter((v, i, arr) => v && arr.indexOf(v) === i);

  for (const modelName of candidateModels) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_API_KEY}`;
    const body = {
      contents,
      generationConfig: {
        temperature: 0.85,
        maxOutputTokens: 2500,
      },
    };
    if (jsonMode) {
      body.generationConfig.responseMimeType = "application/json";
    }
    if (systemInstruction) {
      body.systemInstruction = { parts: [{ text: systemInstruction }] };
    }

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text;
    } catch (_) {
      continue;
    }
  }
  return null;
}

// Phân tích ngầm từ nhật ký gần đây của người dùng (không lộ ra ngoài)
function getSilentUserContext(userId) {
  const recentJournals = db
    .prepare(
      "SELECT weather_type, balance_score, note FROM journals WHERE user_id = ? ORDER BY id DESC LIMIT 3",
    )
    .all(userId);
  const recentSleep = db
    .prepare(
      "SELECT sleep_hours, sleep_quality FROM sleep_logs WHERE user_id = ? ORDER BY id DESC LIMIT 2",
    )
    .all(userId);

  const parts = [];
  if (recentJournals.length) {
    parts.push(
      "Nhật ký gần đây: " +
        recentJournals
          .map(
            (j) =>
              `[${j.weather_type}, điểm thư thái ${j.balance_score}/10: ${j.note || "không ghi chú"}]`,
          )
          .join(" | "),
    );
  }
  if (recentSleep.length) {
    parts.push(
      "Giấc ngủ gần đây: " +
        recentSleep
          .map((s) => `${s.sleep_hours}h (chất lượng ${s.sleep_quality}/5)`)
          .join(", "),
    );
  }
  return parts.join(". ");
}

// =========================================================================
// ROUTES: TÀI KHOẢN & NGƯỜI DÙNG
// =========================================================================
app.post("/api/auth/anonymous", (req, res) => {
  const info = db
    .prepare("INSERT INTO users (nickname) VALUES (?)")
    .run("Người bạn đồng hành");
  const uid = Number(info.lastInsertRowid);

  const insGoal = db.prepare(
    "INSERT INTO goals (user_id, title) VALUES (?, ?)",
  );
  insGoal.run(uid, "Đọc xong một mẩu truyện hay dài 1 trang A4");
  insGoal.run(uid, "Uống đủ nước và nghỉ mắt 5 phút giữa giờ");

  res.json({ token: createToken(uid) });
});

app.post("/api/auth/register", (req, res) => {
  const { nickname, email, password } = req.body;
  if (!email || !password)
    return res
      .status(400)
      .json({ error: "Vui lòng nhập đầy đủ email và mật khẩu" });
  const exists = db
    .prepare("SELECT id FROM users WHERE email = ?")
    .get(email.trim().toLowerCase());
  if (exists)
    return res.status(400).json({ error: "Email này đã được sử dụng" });

  const info = db
    .prepare(
      "INSERT INTO users (nickname, email, password_hash) VALUES (?, ?, ?)",
    )
    .run(
      nickname?.trim() || "Người bạn đồng hành",
      email.trim().toLowerCase(),
      hashPassword(password),
    );
  res.json({ token: createToken(Number(info.lastInsertRowid)) });
});

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.status(400).json({ error: "Vui lòng nhập email và mật khẩu" });
  const user = db
    .prepare("SELECT * FROM users WHERE email = ?")
    .get(email.trim().toLowerCase());
  if (!user || user.password_hash !== hashPassword(password)) {
    return res
      .status(401)
      .json({ error: "Email hoặc mật khẩu chưa chính xác" });
  }
  res.json({ token: createToken(user.id) });
});

app.get("/api/user/me", authMiddleware, (req, res) => {
  const { password_hash, ...safeUser } = req.user;
  res.json(safeUser);
});

app.patch("/api/user/preferences", authMiddleware, (req, res) => {
  if (typeof req.body.dark_mode === "boolean") {
    db.prepare("UPDATE users SET dark_mode = ? WHERE id = ?").run(
      req.body.dark_mode ? 1 : 0,
      req.user.id,
    );
  }
  res.json({ ok: true });
});

app.delete("/api/user/account", authMiddleware, (req, res) => {
  const uid = req.user.id;
  db.prepare("DELETE FROM journals WHERE user_id = ?").run(uid);
  db.prepare("DELETE FROM sleep_logs WHERE user_id = ?").run(uid);
  db.prepare("DELETE FROM goals WHERE user_id = ?").run(uid);
  db.prepare("DELETE FROM gratitude_logs WHERE user_id = ?").run(uid);
  db.prepare("DELETE FROM chat_messages WHERE user_id = ?").run(uid);
  db.prepare("DELETE FROM users WHERE id = ?").run(uid);
  res.json({ ok: true });
});

// =========================================================================
// ROUTES: CHATBOT AI TỰ NHIÊN LIỀN MẠCH HỘI THOẠI
// =========================================================================
app.get("/api/chat", authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      "SELECT id, role, content, created_at FROM chat_messages WHERE user_id = ? ORDER BY id ASC LIMIT 50",
    )
    .all(req.user.id);
  res.json(rows);
});

app.post("/api/chat", authMiddleware, async (req, res) => {
  const { message, history = [], silentContext = "" } = req.body;
  if (!message || !message.trim())
    return res.status(400).json({ error: "Tin nhắn trống" });

  const userMsg = message.trim();
  const crisisAlert =
    /(tự tử|tự hại|muốn chết|kết thúc cuộc sống|không muốn sống)/i.test(
      userMsg,
    );

  db.prepare(
    "INSERT INTO chat_messages (user_id, role, content) VALUES (?, ?, ?)",
  ).run(req.user.id, "user", userMsg);

  const dbSilent = getSilentUserContext(req.user.id);
  const mergedSilent = [dbSilent, silentContext].filter(Boolean).join(" | ");

  const systemPrompt = `Bạn là một người bạn thân thiết, tinh tế và giàu sự thấu cảm trên không gian đọc sách & sống chậm MINDCARE.
Nguyên tắc trò chuyện BẮT BUỘC:
1. Trả lời hoàn toàn tự nhiên như người thật đang nhắn tin tâm sự (xưng "mình", gọi "bạn").
2. Tuyệt đối KHÔNG dùng giọng máy móc, KHÔNG dùng từ ngữ bệnh viện hay gắn nhãn tâm lý (như "bệnh tâm lý", "trầm cảm", "rối loạn", "điều trị"), KHÔNG liệt kê gạch đầu dòng khô cứng.
3. Đọc kỹ toàn bộ lịch sử hội thoại phía trên để nối tiếp đúng mạch câu chuyện, nhắc lại chi tiết bạn ấy vừa kể ở các câu trước để thể hiện sự lắng nghe thật sự, tuyệt đối không trả lời lạc đề.
4. Nếu nhận thấy bạn ấy đang mệt mỏi, mất ngủ hoặc áp lực, hãy đồng cảm nhẹ nhàng, hỏi thăm tự nhiên và thỉnh thoảng khéo léo rủ bạn ấy đọc một mẩu truyện hay ở mục "Truyện - Báo" hoặc thử vài câu hỏi vui về thói quen sinh hoạt.
5. Nếu bạn ấy có dấu hiệu muốn làm hại bản thân, hãy giữ giọng ấm áp, chân thành khuyên bạn ấy gọi ngay tổng đài miễn phí 111 hoặc 096 306 1414 để có người ở bên bảo vệ ngay lúc này.
6. Độ dài vừa phải (3–5 câu tự nhiên, ấm áp, gần gũi).
${mergedSilent ? `\n[Thông tin ngầm từ nhật ký & giấc ngủ của bạn ấy — chỉ dùng để thấu hiểu tinh tế, tuyệt đối không nói thẳng là bạn đã đọc nhật ký]: ${mergedSilent}` : ""}`;

  const dbHistory = db
    .prepare(
      "SELECT role, content FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 12",
    )
    .all(req.user.id)
    .reverse();

  const conversationToSend =
    dbHistory.length > 1
      ? dbHistory
      : [...history.slice(-10), { role: "user", content: userMsg }];

  const geminiContents = conversationToSend.map((m) => ({
    role: m.role === "user" ? "user" : "model",
    parts: [{ text: m.content }],
  }));

  let aiReply = await callGemini(geminiContents, systemPrompt, false);

  if (!aiReply) {
    const prevUser = conversationToSend
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    const prevTopic = prevUser.length >= 2 ? prevUser[prevUser.length - 2] : "";
    if (crisisAlert) {
      aiReply =
        "Cảm ơn bạn đã tin tưởng nói ra điều này với mình. Bạn không phải đi qua những ngày nặng nề này một mình đâu — hãy gọi ngay số 111 hoặc 096 306 1414 để có người lắng nghe trực tiếp và ở bên bảo vệ bạn ngay lúc này nhé.";
    } else if (prevTopic) {
      aiReply = `Mình hiểu mà, nối tiếp chuyện "${prevTopic}" bạn vừa kể thì đúng là không dễ để gạt sang một bên ngay được. Nghe bạn nói thêm "${userMsg}", theo bạn điều nhỏ nhất nào ngay lúc này có thể giúp bạn dễ chịu hơn một chút?`;
    } else {
      aiReply = `Mình đang nghe bạn kể về "${userMsg}" đây. Hôm nay chuyện đó diễn ra thế nào, kể thêm cho mình nghe với nhé?`;
    }
  }

  db.prepare(
    "INSERT INTO chat_messages (user_id, role, content) VALUES (?, ?, ?)",
  ).run(req.user.id, "assistant", aiReply);
  res.json({ reply: aiReply, crisisAlert });
});

app.delete("/api/chat", authMiddleware, (req, res) => {
  db.prepare("DELETE FROM chat_messages WHERE user_id = ?").run(req.user.id);
  res.json({ ok: true });
});

// =========================================================================
// ROUTES: GEMINI 3.8 SÁNG TÁC TRUYỆN - BÁO DÀI CHUẨN 1 TRANG A4 KÈM HÌNH ẢNH
// =========================================================================
const curatedImages = {
  sleep:
    "https://images.unsplash.com/photo-1519681393784-d120267933ba?auto=format&fit=crop&w=1000&q=80",
  stress:
    "https://images.unsplash.com/photo-1544787219-7f47ccb76574?auto=format&fit=crop&w=1000&q=80",
  sad: "https://images.unsplash.com/photo-1441974231531-c6227db76b6e?auto=format&fit=crop&w=1000&q=80",
  general:
    "https://images.unsplash.com/photo-1499750310107-5fef28a66643?auto=format&fit=crop&w=1000&q=80",
};

app.post("/api/stories/generate", async (req, res) => {
  const { topic = "một buổi chiều bình yên", moodHint = "general" } = req.body;

  const prompt = `Hãy sáng tác một bài tản văn / truyện ngắn / bài báo đời sống thật cuốn hút, ấm áp và giàu chất văn học bằng tiếng Việt về chủ đề: "${topic}".
Yêu cầu BẮT BUỘC:
1. Độ dài chuẩn 1 trang A4 (khoảng 600 đến 800 chữ), chia thành 5 đến 7 đoạn văn mạch lạc, giàu hình ảnh đời thường, tinh tế và chạm đến cảm xúc người đọc.
2. Tuyệt đối KHÔNG dùng các từ ngữ bệnh lý hay giảng đạo lý khô khan (không dùng "bệnh tâm lý", "trầm cảm", "rối loạn", "điều trị"). Hãy lồng ghép sự chữa lành, cách tháo gỡ áp lực, tìm lại niềm vui hoặc giấc ngủ ngon một cách tự nhiên qua câu chuyện nhân vật.
3. Ngữ cảnh tâm trạng ẩn của người đọc: ${moodHint}.
4. Trả về đúng JSON hợp lệ với các trường:
{
  "title": "Tiêu đề thật hay và gợi mở",
  "category": "Truyện ngắn & Tản văn",
  "readTime": "5 phút đọc • Chuẩn 1 trang A4",
  "image": "${curatedImages[moodHint] || curatedImages.general}",
  "excerpt": "Đoạn tóm tắt 2 câu gợi tò mò",
  "content": "Toàn bộ nội dung dài 600-800 chữ, các đoạn cách nhau bằng \\n\\n",
  "reflection": "Một câu hỏi gợi mở nhẹ nhàng ở cuối bài"
}`;

  try {
    const raw = await callGemini(
      [{ role: "user", parts: [{ text: prompt }] }],
      "",
      true,
    );
    if (!raw)
      return res
        .status(503)
        .json({ error: "Chưa kết nối được model Gemini 3.8" });
    const cleaned = raw.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed.image)
      parsed.image = curatedImages[moodHint] || curatedImages.general;
    res.json(parsed);
  } catch (err) {
    res.status(500).json({ error: "Không thể tạo bài viết mới lúc này" });
  }
});

// =========================================================================
// ROUTES: NHẬT KÝ MỖI NGÀY & GIẤC NGỦ
// =========================================================================
app.get("/api/journals", authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      "SELECT * FROM journals WHERE user_id = ? ORDER BY id DESC LIMIT 30",
    )
    .all(req.user.id);
  res.json(rows);
});

app.post("/api/journals", authMiddleware, async (req, res) => {
  const {
    mood_label,
    weather_type,
    weather_emoji,
    balance_score = 7,
    tags = [],
    note = "",
  } = req.body;

  let aiReflection =
    Number(balance_score) <= 5
      ? "Cảm ơn bạn đã thật lòng viết ra những dòng này. Hôm nay có vẻ hơi nhiều suy nghĩ rồi, tối nay nhớ dành cho mình một khoảng nghỉ thật êm nhé."
      : "Thật vui khi thấy bạn dành thời gian lắng nghe bản thân hôm nay. Mong những điều dịu dàng sẽ tiếp tục đồng hành cùng bạn.";

  if (GEMINI_API_KEY && note.trim()) {
    const prompt = `Người dùng vừa viết nhật ký hôm nay (${weather_type}, mức thư thái ${balance_score}/10): "${note}".
Hãy viết 2 câu phản hồi ngắn gọn, ấm áp như một người bạn thân đang đọc cuốn sổ tay này (không dùng từ ngữ bệnh lý hay tư vấn y tế).`;
    const aiText = await callGemini([
      { role: "user", parts: [{ text: prompt }] },
    ]);
    if (aiText) aiReflection = aiText.trim();
  }

  db.prepare(
    "INSERT INTO journals (user_id, mood_label, weather_type, weather_emoji, balance_score, tags, note, ai_reflection) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    req.user.id,
    mood_label || "Thư thái",
    weather_type || "Gió nhẹ",
    weather_emoji || "🍃",
    Number(balance_score),
    JSON.stringify(tags),
    note,
    aiReflection,
  );

  res.json({ ok: true, ai_reflection: aiReflection });
});

app.get("/api/sleep", authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      "SELECT * FROM sleep_logs WHERE user_id = ? ORDER BY id DESC LIMIT 14",
    )
    .all(req.user.id);
  res.json(rows);
});

app.post("/api/sleep", authMiddleware, (req, res) => {
  const { sleep_hours = 7.5, sleep_quality = 4 } = req.body;
  db.prepare(
    "INSERT INTO sleep_logs (user_id, sleep_hours, sleep_quality) VALUES (?, ?, ?)",
  ).run(req.user.id, Number(sleep_hours), Number(sleep_quality));
  res.json({ ok: true });
});

// =========================================================================
// ROUTES: THÓI QUEN NHỎ, LỌ BIẾT ƠN, BỨC TƯỜNG TỬ TẾ & THỐNG KÊ
// =========================================================================
app.get("/api/goals", authMiddleware, (req, res) => {
  const rows = db
    .prepare("SELECT * FROM goals WHERE user_id = ? ORDER BY id DESC")
    .all(req.user.id);
  res.json(rows);
});

app.post("/api/goals", authMiddleware, (req, res) => {
  if (!req.body.title?.trim())
    return res.status(400).json({ error: "Thiếu nội dung" });
  db.prepare("INSERT INTO goals (user_id, title) VALUES (?, ?)").run(
    req.user.id,
    req.body.title.trim(),
  );
  res.json({ ok: true });
});

app.patch("/api/goals/:id", authMiddleware, (req, res) => {
  db.prepare("UPDATE goals SET completed = ? WHERE id = ? AND user_id = ?").run(
    req.body.completed ? 1 : 0,
    req.params.id,
    req.user.id,
  );
  res.json({ ok: true });
});

app.delete("/api/goals/:id", authMiddleware, (req, res) => {
  db.prepare("DELETE FROM goals WHERE id = ? AND user_id = ?").run(
    req.params.id,
    req.user.id,
  );
  res.json({ ok: true });
});

app.get("/api/gratitude", authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      "SELECT * FROM gratitude_logs WHERE user_id = ? ORDER BY id DESC LIMIT 20",
    )
    .all(req.user.id);
  res.json(rows);
});

app.post("/api/gratitude", authMiddleware, (req, res) => {
  if (!req.body.content?.trim())
    return res.status(400).json({ error: "Thiếu nội dung" });
  db.prepare("INSERT INTO gratitude_logs (user_id, content) VALUES (?, ?)").run(
    req.user.id,
    req.body.content.trim(),
  );
  res.json({ ok: true });
});

app.get("/api/kindness", (req, res) => {
  const rows = db
    .prepare("SELECT * FROM kindness_wall ORDER BY id DESC LIMIT 20")
    .all();
  res.json(rows);
});

app.post("/api/kindness", authMiddleware, (req, res) => {
  if (!req.body.message?.trim())
    return res.status(400).json({ error: "Thiếu lời nhắn" });
  db.prepare(
    "INSERT INTO kindness_wall (author_alias, message) VALUES (?, ?)",
  ).run(req.user.nickname || "Người bạn ẩn danh", req.body.message.trim());
  res.json({ ok: true });
});

app.post("/api/kindness/:id/heart", (req, res) => {
  db.prepare(
    "UPDATE kindness_wall SET hearts_count = hearts_count + 1 WHERE id = ?",
  ).run(req.params.id);
  res.json({ ok: true });
});

app.get("/api/kindness/random", (req, res) => {
  const row = db
    .prepare("SELECT * FROM kindness_wall ORDER BY RANDOM() LIMIT 1")
    .get();
  res.json(
    row || {
      message: "Hôm nay hãy dịu dàng với chính mình hơn một chút nhé!",
      author_alias: "MINDCARE",
    },
  );
});

app.get("/api/analytics/overview", authMiddleware, (req, res) => {
  const weatherDistribution = db
    .prepare(
      "SELECT weather_type, COUNT(*) as count FROM journals WHERE user_id = ? GROUP BY weather_type",
    )
    .all(req.user.id);
  res.json({ weatherDistribution });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(frontendDir, "index.html"));
});

app.listen(PORT, () => {
  console.log(
    `MINDCARE Server (Model: ${GEMINI_MODEL}) đang chạy tại: http://localhost:${PORT}`,
  );
});
