import dotenv from 'dotenv';
import * as path from 'node:path';
import { env, PrismaConfig } from 'prisma/config';

// Load Render secret file, root .env first, then local .env
dotenv.config({ path: '/etc/secrets/.env' });
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config();

const directUrl = process.env.DIRECT_URL && process.env.DIRECT_URL.trim();
const rawDbUrl =
  (process.env.DATABASE_URL && process.env.DATABASE_URL.trim()) ||
  (process.env.PROD_DB_URL && process.env.PROD_DB_URL.trim());

const isGenerateCommand = process.argv.some(arg => arg.includes('generate'));

if (!directUrl && !rawDbUrl && !isGenerateCommand) {
  throw new Error('DATABASE_URL is not set. Make sure DATABASE_URL is present in your .env file or environment.');
}

// Prisma Migrate uses session-level advisory locks (pg_advisory_lock) which
// time out (P1002) over Neon's PgBouncer -pooler endpoint. Use DIRECT_URL if
// provided, otherwise strip -pooler for Prisma CLI commands while keeping
// runtime queries on DATABASE_URL.
function toDirectNeonUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('.neon.tech') && parsed.hostname.includes('-pooler.')) {
      parsed.hostname = parsed.hostname.replace('-pooler.', '.');
      return parsed.toString();
    }
  } catch {
    // Fall back to the original URL if it isn't a standard URL.
  }
  return url;
}

const finalUrl =
  directUrl ||
  (rawDbUrl ? toDirectNeonUrl(rawDbUrl) : 'postgresql://placeholder:placeholder@localhost:5432/placeholder');

export default {
  datasource: {
    url: finalUrl,
  },
  schema: path.join('prisma', 'schema'),
  migrations: {
    path: path.join('prisma', 'migrations'),
    seed: 'pnpm exec tsx prisma/seed/seed.ts',
    // prisma\seed\seed.ts
  },
} satisfies PrismaConfig;
