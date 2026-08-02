const crypto = require("crypto");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const pool = require("../db");
const { sendPasswordResetCodeEmail } = require("../utils/resend");

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_RESET_TTL_MINUTES = Math.max(
  1,
  Number(process.env.PASSWORD_RESET_TTL_MINUTES) || 10
);
const PASSWORD_RESET_RESEND_COOLDOWN_SECONDS = Math.max(
  0,
  Number(process.env.PASSWORD_RESET_RESEND_COOLDOWN_SECONDS) || 60
);

function sanitizeText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeEmail(value) {
  const normalized = sanitizeText(value);
  return normalized ? normalized.toLowerCase() : null;
}

function maskEmail(email) {
  const [local = "", domain = ""] = String(email || "").split("@");
  if (!local || !domain) return "";

  const visibleLocal =
    local.length <= 2
      ? `${local.charAt(0)}***`
      : `${local.charAt(0)}${"*".repeat(Math.min(local.length - 2, 4))}${local.charAt(local.length - 1)}`;

  return `${visibleLocal}@${domain}`;
}

function hashPasswordResetCode(userId, email, code) {
  const secret = String(
    process.env.PASSWORD_RESET_SECRET || process.env.JWT_SECRET || ""
  );

  return crypto
    .createHash("sha256")
    .update(`${userId}:${email}:${code}:${secret}`)
    .digest("hex");
}

async function ensurePasswordResetCodesTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      consumed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_password_reset_codes_user_id
     ON password_reset_codes(user_id)`
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_password_reset_codes_expires_at
     ON password_reset_codes(expires_at)`
  );
}

function buildPasswordResetRequestResponse(email) {
  return {
    success: true,
    code_sent: true,
    masked_email: maskEmail(email),
    expires_in_seconds: PASSWORD_RESET_TTL_MINUTES * 60,
  };
}

function resolveTrustLevel(user) {
  if (user?.one_way_verified) return 5;
  if (user?.driver_verified && user?.vehicle_verified) return 4;
  if (user?.payment_linked) return 3;
  if (user?.email_verified && user?.phone_verified) return 2;
  return 1;
}

/**
 * Register
 */
exports.register = async (req, res) => {
  const {
    phone,
    password,
    confirmPassword,
    confirm_password,
    password_confirmation,
    name,
    role = "passenger",
    avatar_id,
    avatar,
  } = req.body;
  const resolvedAvatarId = avatar_id || avatar || "guy";

  if (!phone || !password || !name) {
    return res.status(400).json({ message: "Name, phone and password required" });
  }

  const normalizedPassword = String(password).trim();
  const repeatedPassword = String(confirmPassword || confirm_password || password_confirmation || "").trim();
  if (!repeatedPassword) {
    return res.status(400).json({ message: "Password confirmation is required" });
  }

  if (normalizedPassword !== repeatedPassword) {
    return res.status(400).json({ message: "Password and password confirmation do not match" });
  }

  if (!/^[0-9]{8}$/.test(phone)) {
    return res.status(400).json({ message: "Invalid phone number" });
  }

  if (password.length < 6) {
    return res.status(400).json({ message: "Password must be at least 6 characters" });
  }

  if (!["passenger", "driver"].includes(role)) {
    return res.status(400).json({ message: "Invalid role" });
  }

  try {
    const existing = await pool.query(
      "SELECT id FROM users WHERE phone=$1",
      [phone]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({ message: "Phone already registered" });
    }

    const hash = await bcrypt.hash(normalizedPassword, 12);

    const { rows } = await pool.query(
      `
      INSERT INTO users (
        phone, password_hash, name, role, avatar_id, rating, email_verified, phone_verified, identity_verified, driver_license_verified, payment_linked, driver_verified, one_way_verified
      ) VALUES (
        $1, $2, $3, $4, $5, 1, false, false, false, false, false, false, false
      )
      RETURNING id, phone, name, role, avatar_id, rating,
                balance, locked_balance,
                email_verified, phone_verified, identity_verified, driver_license_verified,
                payment_linked, driver_verified, one_way_verified,
                verification_status, verification_submitted_at, verification_approved_at, verification_rejected_at, verification_note
      `,
      [phone, hash, name, role, resolvedAvatarId]
    );

    const user = rows[0];

    const token = jwt.sign(
      { userId: user.id },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.status(201).json({
      token,
      user: {
        id: user.id,
        phone: user.phone,
        name: user.name,
        role: user.role,
        avatar_id: user.avatar_id,
        rating: Number(user.rating ?? 1),
        balance: Number(user.balance ?? 0),
        locked_balance: Number(user.locked_balance ?? 0),
        email_verified: Boolean(user.email_verified),
        phone_verified: Boolean(user.phone_verified),
        identity_verified: Boolean(user.identity_verified),
        driver_license_verified: Boolean(user.driver_license_verified),
        vehicle_verified: false,
        verification_status: user.verification_status,
        verification_submitted_at: user.verification_submitted_at,
        verification_approved_at: user.verification_approved_at,
        verification_rejected_at: user.verification_rejected_at,
        verification_note: user.verification_note,
        trust_level: resolveTrustLevel(user),
      },
    });
  } catch (err) {
    console.error("Register error:", err);
    res.status(500).json({ message: "Server error" });
  }
};

/**
 * Login
 */
exports.login = async (req, res) => {
  const { phone, password } = req.body;

  if (!phone || !password) {
    return res.status(400).json({ message: "Phone and password required" });
  }

  try {
    const { rows } = await pool.query(
      `
      SELECT
        *,
        COALESCE((
          SELECT BOOL_OR(v.vehicle_verified)
          FROM vehicles v
          WHERE v.user_id = users.id
        ), FALSE) AS vehicle_verified,
        (CASE
          WHEN one_way_verified THEN 5
          WHEN driver_verified AND COALESCE((
            SELECT BOOL_OR(v.vehicle_verified)
            FROM vehicles v
            WHERE v.user_id = users.id
          ), FALSE) THEN 4
          WHEN payment_linked THEN 3
          WHEN email_verified AND phone_verified THEN 2
          ELSE 1
        END) AS trust_level
      FROM users
      WHERE phone = $1
      `,
      [phone]
    );

    const user = rows[0];
    if (!user) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    if (user.is_blocked) {
      return res.status(403).json({ message: "Account is blocked" });
    }

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    await pool.query(
      "UPDATE users SET last_login_at = NOW() WHERE id=$1",
      [user.id]
    );

    const token = jwt.sign(
      { userId: user.id },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({
      token,
      user: {
        id: user.id,
        phone: user.phone,
        name: user.name,
        role: user.role,
        avatar_id: user.avatar_id,
        rating: Number(user.rating ?? 1),
        balance: Number(user.balance ?? 0),
        locked_balance: Number(user.locked_balance ?? 0),
        email_verified: Boolean(user.email_verified),
        phone_verified: Boolean(user.phone_verified),
        identity_verified: Boolean(user.identity_verified),
        driver_license_verified: Boolean(user.driver_license_verified),
        vehicle_verified: Boolean(user.vehicle_verified),
        verification_status: user.verification_status,
        verification_submitted_at: user.verification_submitted_at,
        verification_approved_at: user.verification_approved_at,
        verification_rejected_at: user.verification_rejected_at,
        verification_note: user.verification_note,
        trust_level: Number(user.trust_level ?? resolveTrustLevel(user)),
      },
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ message: "Server error" });
  }
};

/**
 * Request password reset by verified email
 */
exports.requestPasswordReset = async (req, res) => {
  let client;

  try {
    const email = sanitizeEmail(req.body?.email || req.body?.mail);

    if (!email) {
      return res.status(400).json({ message: "Email is required" });
    }

    if (!EMAIL_REGEX.test(email)) {
      return res.status(400).json({ message: "Invalid email address" });
    }

    await ensurePasswordResetCodesTable();

    const userResult = await pool.query(
      `SELECT id, email, COALESCE(email_verified, FALSE) AS email_verified
       FROM users
       WHERE LOWER(email) = LOWER($1)
       LIMIT 1`,
      [email]
    );
    const user = userResult.rows[0];

    if (!user || !user.email_verified) {
      return res.json(buildPasswordResetRequestResponse(email));
    }

    if (PASSWORD_RESET_RESEND_COOLDOWN_SECONDS > 0) {
      const cooldownResult = await pool.query(
        `SELECT EXTRACT(EPOCH FROM (NOW() - created_at)) AS elapsed_seconds
         FROM password_reset_codes
         WHERE user_id = $1
           AND email = $2
           AND consumed_at IS NULL
           AND expires_at > NOW()
         ORDER BY created_at DESC
         LIMIT 1`,
        [user.id, email]
      );

      const elapsedSeconds = Number(cooldownResult.rows[0]?.elapsed_seconds);
      if (
        Number.isFinite(elapsedSeconds) &&
        elapsedSeconds < PASSWORD_RESET_RESEND_COOLDOWN_SECONDS
      ) {
        const retryAfter = Math.ceil(
          PASSWORD_RESET_RESEND_COOLDOWN_SECONDS - elapsedSeconds
        );
        return res.status(429).json({
          message: `Шинэ код авахын өмнө ${retryAfter} секунд хүлээнэ үү.`,
          retry_after_seconds: retryAfter,
        });
      }
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashPasswordResetCode(user.id, email, code);
    const expiresAt = new Date(
      Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000
    );

    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM password_reset_codes WHERE user_id = $1",
      [user.id]
    );
    await client.query(
      `INSERT INTO password_reset_codes (user_id, email, code_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [user.id, email, codeHash, expiresAt]
    );

    await sendPasswordResetCodeEmail({
      to: email,
      code,
      expiresInMinutes: PASSWORD_RESET_TTL_MINUTES,
    });

    await client.query("COMMIT");

    res.json(buildPasswordResetRequestResponse(email));
  } catch (err) {
    console.error("requestPasswordReset error:", err);
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("requestPasswordReset rollback error:", rollbackError);
      }
    }
    res.status(500).json({ message: "Failed to send password reset code" });
  } finally {
    client?.release();
  }
};

/**
 * Confirm password reset by verified email
 */
exports.confirmPasswordReset = async (req, res) => {
  let client;

  try {
    const email = sanitizeEmail(req.body?.email || req.body?.mail);
    const code = sanitizeText(req.body?.code || req.body?.verification_code);
    const normalizedPassword = String(req.body?.password || "").trim();
    const repeatedPassword = String(
      req.body?.confirmPassword ||
        req.body?.confirm_password ||
        req.body?.password_confirmation ||
        ""
    ).trim();

    if (!email) {
      return res.status(400).json({ message: "Email is required" });
    }

    if (!EMAIL_REGEX.test(email)) {
      return res.status(400).json({ message: "Invalid email address" });
    }

    if (!code) {
      return res.status(400).json({ message: "Password reset code is required" });
    }

    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ message: "Password reset code must be 6 digits" });
    }

    if (!normalizedPassword || !repeatedPassword) {
      return res.status(400).json({ message: "Password confirmation is required" });
    }

    if (normalizedPassword.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters" });
    }

    if (normalizedPassword !== repeatedPassword) {
      return res.status(400).json({ message: "Password and password confirmation do not match" });
    }

    await ensurePasswordResetCodesTable();

    client = await pool.connect();
    await client.query("BEGIN");

    const userResult = await client.query(
      `SELECT id
       FROM users
       WHERE LOWER(email) = LOWER($1)
         AND COALESCE(email_verified, FALSE) = TRUE
       LIMIT 1
       FOR UPDATE`,
      [email]
    );
    const user = userResult.rows[0];

    if (!user) {
      await client.query("ROLLBACK");
      client.release();
      client = null;
      return res.status(400).json({ message: "No active password reset code found" });
    }

    const codeResult = await client.query(
      `SELECT id, code_hash, expires_at
       FROM password_reset_codes
       WHERE user_id = $1
         AND email = $2
         AND consumed_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [user.id, email]
    );

    const resetCode = codeResult.rows[0];
    if (!resetCode) {
      await client.query("ROLLBACK");
      client.release();
      client = null;
      return res.status(400).json({ message: "No active password reset code found" });
    }

    if (new Date(resetCode.expires_at).getTime() <= Date.now()) {
      await client.query(
        `DELETE FROM password_reset_codes
         WHERE user_id = $1
           AND email = $2
           AND consumed_at IS NULL`,
        [user.id, email]
      );
      await client.query("COMMIT");
      client.release();
      client = null;
      return res.status(400).json({ message: "Password reset code has expired" });
    }

    const expectedHash = hashPasswordResetCode(user.id, email, code);
    if (resetCode.code_hash !== expectedHash) {
      await client.query("ROLLBACK");
      client.release();
      client = null;
      return res.status(400).json({ message: "Invalid password reset code" });
    }

    const passwordHash = await bcrypt.hash(normalizedPassword, 12);
    await client.query(
      "UPDATE users SET password_hash = $1 WHERE id = $2",
      [passwordHash, user.id]
    );

    await client.query(
      `UPDATE password_reset_codes
       SET consumed_at = NOW()
       WHERE id = $1`,
      [resetCode.id]
    );

    await client.query(
      `DELETE FROM password_reset_codes
       WHERE user_id = $1
         AND id <> $2`,
      [user.id, resetCode.id]
    );

    await client.query("COMMIT");

    res.json({ success: true });
  } catch (err) {
    console.error("confirmPasswordReset error:", err);
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("confirmPasswordReset rollback error:", rollbackError);
      }
    }
    res.status(500).json({ message: "Failed to reset password" });
  } finally {
    client?.release();
  }
};

/**
 * Set role
 */
exports.setRole = async (req, res) => {
  try {
    const userId = req.user.id;
    const { role } = req.body;

    if (!["driver", "passenger"].includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }

    await pool.query(
      "UPDATE users SET role = $1 WHERE id = $2",
      [role, userId]
    );

    res.json({ success: true, role });
  } catch (err) {
    console.error("setRole error:", err);
    res.status(500).json({ message: "Failed to set role" });
  }
};
