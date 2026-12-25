import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z
    .string()
    .trim()
    .regex(/^postgres(ql)?:\/\/\S+$/, 'DATABASE_URL must be a single postgresql://... connection string'),
  REDIS_URL: z
    .string()
    .trim()
    .regex(/^rediss?:\/\/\S+$/, 'REDIS_URL must be a single redis:// or rediss://... URL (not a redis-cli command)'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 chars'),
  WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().positive().default(300),
  WEBHOOK_DUPLICATE_STATUS: z.coerce.number().int().default(409),
  RIDER_OFFLINE_SEC: z.coerce.number().positive().default(60),
  OFFER_TTL_SEC: z.coerce.number().positive().default(30),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(6000),
  EVAL_MODE: bool,
  AUTO_ACCEPT_ON_PAYMENT: bool,
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  GEMINI_API_KEY: z.string().trim().optional(),
  // Tried in order; the next one is used when a model is rate-limited or down.
  GEMINI_MODELS: z
    .string()
    .default('gemini-3.5-flash-lite,gemini-3.1-flash-lite')
    .transform((s) => s.split(',').map((m) => m.trim()).filter(Boolean)),
});

export type Config = z.infer<typeof schema>;

export const config: Config = schema.parse(process.env);
