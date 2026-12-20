import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_SSL: z.string().optional().transform(value => value === 'true'),
  CORS_ORIGINS: z.string().default('https://lifestyle-junkie.github.io,http://localhost:5500,http://127.0.0.1:5500'),
  TRUST_PROXY: z.string().optional().transform(value => value === 'true'),
  S3_ENDPOINT: z.string().optional().default(''),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().optional().default(''),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  S3_PUBLIC_BASE_URL: z.string().optional().default(''),
  S3_FORCE_PATH_STYLE: z.string().optional().transform(value => value !== 'false'),
  S3_MAX_PHOTO_BYTES: z.coerce.number().int().positive().default(10_000_000),
  S3_MAX_AUDIO_BYTES: z.coerce.number().int().positive().default(5_000_000)
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues.map(issue => issue.message).join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const config = Object.freeze({
  ...parsed.data,
  corsOrigins: parsed.data.CORS_ORIGINS.split(',').map(value => value.trim()).filter(Boolean),
  objectStorageEnabled: Boolean(
    parsed.data.S3_ENDPOINT &&
    parsed.data.S3_BUCKET &&
    parsed.data.S3_ACCESS_KEY_ID &&
    parsed.data.S3_SECRET_ACCESS_KEY &&
    parsed.data.S3_PUBLIC_BASE_URL
  )
});
