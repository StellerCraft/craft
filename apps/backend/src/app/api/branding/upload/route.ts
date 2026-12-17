import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/api/with-auth';
import { validateBrandingFile } from '@/lib/customization/validate-branding-file';
import {
    validateContentLength,
    MAX_BRANDING_FILE_BYTES,
    formatBytes,
} from '@/lib/api/validate-request-size';
import {
    validateUploadMetadata,
    formatValidationErrors,
} from '@/lib/validation/schema-validator';

/**
 * POST /api/branding/upload
 *
 * Enforces path-based namespacing: uploads are stored at {user_id}/{filename}
 * RLS policies in storage bucket prevent cross-user access.
 *
 * Maximum upload size is 2 MB (MAX_BRANDING_FILE_BYTES), enforced both via
 * the Content-Length header and the actual file size.
 *
 * On success returns { url } — the public URL to the uploaded asset.
 * On validation failure returns { error, code } with 422 status.
 * On storage error returns { error } with 500 status.
 *
 * NOTE: Storage is not yet wired, so a validated upload currently returns
 * 501 { error, code: 'STORAGE_NOT_CONFIGURED' } instead of a URL.
 * Tracking issue: https://github.com/craft/issues/1404
 */
export const POST = withAuth(async (req: NextRequest, { supabase, user }) => {
    try {
        // Validate request size before buffering entire body
        const contentLength = req.headers.get('content-length');
        const sizeValidation = validateContentLength(
            contentLength,
            MAX_BRANDING_FILE_BYTES,
        );

        if (!sizeValidation.valid) {
            return NextResponse.json(
                { error: sizeValidation.message },
                { status: 413 },
            );
        }

        let formData: FormData;
        try {
            formData = await req.formData();
        } catch (err: unknown) {
            // Do not log raw parser errors — they may echo request payload details.
            console.error('[branding-upload] form parsing error');
            return NextResponse.json(
                { error: 'Expected multipart/form-data' },
                { status: 400 },
            );
        }

        // Validate file field
        const file = formData.get('file');
        if (!(file instanceof File)) {
            return NextResponse.json(
                { error: 'Missing or invalid "file" field' },
                { status: 400 },
            );
        }

        // Reject empty files early — an empty upload is never a valid branding asset.
        if (file.size === 0) {
            return NextResponse.json(
                { error: 'File is empty', code: 'EMPTY_FILE' },
                { status: 422 },
            );
        }

        // Additional file size check (safety measure)
        if (file.size > MAX_BRANDING_FILE_BYTES) {
            return NextResponse.json(
                {
                    error: `File exceeds maximum size of ${formatBytes(MAX_BRANDING_FILE_BYTES)}. Received: ${formatBytes(file.size)}.`,
                },
                { status: 413 },
            );
        }

        // Validate optional metadata
        let metadata;
        const metadataField = formData.get('metadata');
        if (metadataField !== null && metadataField !== undefined) {
            if (typeof metadataField !== 'string') {
                return NextResponse.json(
                    { error: 'Metadata field must be a JSON string' },
                    { status: 400 },
                );
            }

            // Treat an empty/whitespace-only metadata field as absent rather than malformed.
            if (metadataField.trim() !== '') {
                try {
                    metadata = JSON.parse(metadataField);
                } catch (err: unknown) {
                    return NextResponse.json(
                        { error: 'Invalid metadata: must be valid JSON' },
                        { status: 400 },
                    );
                }

                // JSON.parse can yield null/primitives; metadata must be a plain object.
                if (
                    metadata === null ||
                    typeof metadata !== 'object' ||
                    Array.isArray(metadata)
                ) {
                    return NextResponse.json(
                        { error: 'Invalid metadata: must be a JSON object' },
                        { status: 400 },
                    );
                }

                const metadataValidation = validateUploadMetadata(metadata);
                if (!metadataValidation.valid) {
                    return NextResponse.json(
                        { error: formatValidationErrors(metadataValidation.errors) },
                        { status: 400 },
                    );
                }
            }
        }

        // Validate file (type, extension, content safety)
        let buffer: Uint8Array;
        try {
            buffer = new Uint8Array(await file.arrayBuffer());
        } catch (err: unknown) {
            console.error('[branding-upload] failed to read file buffer');
            return NextResponse.json(
                { error: 'Failed to read uploaded file', code: 'FILE_READ_ERROR' },
                { status: 400 },
            );
        }

        // Guard against a truncated/empty buffer even if size metadata disagreed.
        if (buffer.byteLength === 0) {
            return NextResponse.json(
                { error: 'File is empty', code: 'EMPTY_FILE' },
                { status: 422 },
            );
        }

        const fileValidation = validateBrandingFile(file.name, file.type, file.size, buffer);

        if (!fileValidation.valid) {
            return NextResponse.json(
                { error: fileValidation.error, code: fileValidation.code },
                { status: 422 },
            );
        }

        // TODO(#1404): upload buffer to Supabase Storage / S3 and return the real URL
        // https://github.com/craft/issues/1404
        return NextResponse.json(
            {
                error: 'Storage not configured',
                code: 'STORAGE_NOT_CONFIGURED',
            },
            { status: 501 },
        );
    } catch (err: unknown) {
        // Never echo internal error messages back to the client.
        console.error('[branding-upload] unexpected error');
        return NextResponse.json(
            { error: 'Upload failed', code: 'UPLOAD_FAILED' },
            { status: 500 },
        );
    }
});
