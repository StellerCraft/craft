import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const profileFieldSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(100, 'Name must be 100 characters or fewer'),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('Invalid email address')
    .max(254, 'Email must be 254 characters or fewer'),
  bio: z
    .string()
    .trim()
    .max(500, 'Bio must be 500 characters or fewer')
    .optional()
    .default(''),
});

export type ProfileFieldInput = z.infer<typeof profileFieldSchema>;

export function validateProfileFields(input: unknown):
  | { ok: true; data: ProfileFieldInput }
  | { ok: false; errors: Record<string, string> } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: { _form: 'Request body must be a JSON object' } };
  }

  const result = profileFieldSchema.safeParse(input);
  if (result.success) {
    return { ok: true, data: result.data };
  }

  const errors: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.length > 0 ? issue.path.join('.') : '_form';
    if (!errors[key]) {
      errors[key] = issue.message;
    }
  }
  return { ok: false, errors };
}

export async function GET(request: NextRequest) {
  const userId = request.headers.get('x-user-id');
  if (!userId) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401 }
    );
  }

  return NextResponse.json({ userId });
}

export async function PATCH(request: NextRequest) {
  const userId = request.headers.get('x-user-id');
  if (!userId) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Malformed JSON body' },
      { status: 400 }
    );
  }

  const validation = validateProfileFields(body);
  if (!validation.ok) {
    return NextResponse.json(
      { error: 'Invalid profile fields', fields: validation.errors },
      { status: 422 }
    );
  }

  return NextResponse.json({ userId, profile: validation.data });
}
