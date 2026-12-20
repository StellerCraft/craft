import { describe, it, expect, beforeEach } from 'vitest';
import { PackageJsonValidator } from './package-json-validator.service';

describe('PackageJsonValidator', () => {
  let validator: PackageJsonValidator;

  beforeEach(() => {
    validator = new PackageJsonValidator();
  });

  describe('valid manifest', () => {
    it('accepts a well-formed package.json with dependencies', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        private: true,
        dependencies: {
          lodash: '^4.17.21',
          express: '~4.18.2',
        },
        devDependencies: {
          vitest: '^1.0.0',
        },
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('accepts a manifest with no dependencies', () => {
      const manifest = {
        name: 'empty-deps',
        version: '0.1.0',
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('accepts a manifest with an empty dependencies object', () => {
      const manifest = {
        name: 'empty-deps-object',
        version: '0.1.0',
        dependencies: {},
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });
  });

  describe('empty manifest', () => {
    it('rejects an empty object', () => {
      const result = validator.validate({});

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects null input', () => {
      const result = validator.validate(null as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects undefined input', () => {
      const result = validator.validate(undefined as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects an empty string', () => {
      const result = validator.validate('' as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('malformed JSON', () => {
    it('rejects a string that is not valid JSON', () => {
      const result = validator.validate('{ "name": "broken", ' as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a JSON array instead of an object', () => {
      const result = validator.validate([] as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a JSON primitive', () => {
      const result = validator.validate(42 as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a manifest with a non-string name', () => {
      const manifest = {
        name: 123,
        version: '1.0.0',
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a manifest with a non-string version', () => {
      const manifest = {
        name: 'example-app',
        version: { major: 1 },
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('malformed dependency versions', () => {
    it('rejects a dependency with an empty version string', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: '',
        },
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a dependency with a non-string version', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: 4,
        },
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a dependency with a malformed semver range', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: 'not-a-version',
        },
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a dependency with a null version', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: null,
        },
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a dependencies field that is not an object', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: ['lodash'],
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a devDependency with a malformed version', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        devDependencies: {
          vitest: '???',
        },
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('denied/invalid private flag', () => {
    it('rejects a non-boolean private flag', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        private: 'yes',
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a numeric private flag', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        private: 1,
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('rejects a null private flag', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        private: null,
      };

      const result = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('accepts a boolean private flag set to false', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        private: false,
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('accepts a boolean private flag set to true', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        private: true,
      };

      const result = validator.validate(manifest);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });
  });

  describe('deterministic retry behavior', () => {
    it('returns identical results for repeated validation of the same valid manifest', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: '^4.17.21',
        },
      };

      const first = validator.validate(manifest);
      const second = validator.validate(manifest);
      const third = validator.validate(manifest);

      expect(first).toEqual(second);
      expect(second).toEqual(third);
    });

    it('returns identical results for repeated validation of the same invalid manifest', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: 'not-a-version',
        },
      };

      const first = validator.validate(manifest);
      const second = validator.validate(manifest);

      expect(first).toEqual(second);
      expect(first.valid).toBe(false);
    });

    it('produces stable error ordering across repeated calls', () => {
      const manifest = {
        name: 123,
        version: 456,
        private: 'yes',
        dependencies: {
          lodash: '',
        },
      };

      const first = validator.validate(manifest as unknown as Record<string, unknown>);
      const second = validator.validate(manifest as unknown as Record<string, unknown>);

      expect(first.errors).toEqual(second.errors);
    });

    it('does not mutate the input manifest during validation', () => {
      const manifest = {
        name: 'example-app',
        version: '1.0.0',
        dependencies: {
          lodash: '^4.17.21',
        },
      };
      const snapshot = JSON.parse(JSON.stringify(manifest));

      validator.validate(manifest);

      expect(manifest).toEqual(snapshot);
    });

    it('recovers cleanly after a failed validation and validates a valid manifest', () => {
      const invalid = validator.validate({});
      expect(invalid.valid).toBe(false);

      const valid = validator.validate({
        name: 'example-app',
        version: '1.0.0',
      });
      expect(valid.valid).toBe(true);
      expect(valid.errors).toEqual([]);
    });
  });
});