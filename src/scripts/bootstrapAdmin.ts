import { getDatabase, closeDatabase } from '../data/database';
import { config } from '../config';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';

function fail(message: string): never {
  console.error(`[admin:bootstrap] ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const emailRaw = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  const confirm = process.env.ADMIN_BOOTSTRAP_CONFIRM;
  const promote = process.argv.includes('--promote');

  if (!emailRaw || emailRaw.trim() === '') {
    fail('ADMIN_EMAIL is required.');
  }
  if (!password || password.trim() === '') {
    fail('ADMIN_PASSWORD is required.');
  }
  if (Buffer.byteLength(password, 'utf8') > 72) {
    fail('ADMIN_PASSWORD must not exceed 72 UTF-8 bytes.');
  }
  if (password.length < 12) {
    fail('ADMIN_PASSWORD must be at least 12 characters long.');
  }

  const email = emailRaw.toLowerCase().trim();
  const db = getDatabase();

  try {
    const adminCount = (
      db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'ADMIN'").get() as { count: number }
    ).count;

    const existing = db
      .prepare('SELECT id, role FROM users WHERE email = ?')
      .get(email) as { id: string; role: string } | undefined;

    if (existing?.role === 'ADMIN') {
      console.log(`[admin:bootstrap] User ${email} is already an ADMIN. No changes made.`);
      return;
    }

    if (adminCount > 0 && !promote) {
      fail(
        'An ADMIN already exists. Re-run with --promote only if you intentionally want to promote an existing user.'
      );
    }

    if (existing) {
      if (!promote) {
        fail(
          `User ${email} already exists with role ${existing.role}. Re-run with --promote to promote it to ADMIN.`
        );
      }
      if (confirm !== 'PROMOTE_EXISTING_USER') {
        fail('Set ADMIN_BOOTSTRAP_CONFIRM=PROMOTE_EXISTING_USER to confirm promotion.');
      }
      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(existing.id);
      console.log(`[admin:bootstrap] Promoted existing user ${email} to ADMIN.`);
      return;
    }

    if (confirm !== 'CREATE_FIRST_ADMIN') {
      fail('Set ADMIN_BOOTSTRAP_CONFIRM=CREATE_FIRST_ADMIN to create the first administrator.');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    db.prepare(`
      INSERT INTO users (id, email, password_hash, name, preferred_region, created_at, role)
      VALUES (?, ?, ?, ?, NULL, ?, 'ADMIN')
    `).run(id, email, passwordHash, email.split('@')[0] || 'admin', createdAt);

    console.log(`[admin:bootstrap] Created ADMIN user ${email}.`);
  } finally {
    closeDatabase();
  }
}

void main().catch((err) => {
  console.error('[admin:bootstrap] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});