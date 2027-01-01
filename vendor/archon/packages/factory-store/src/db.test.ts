import { describe, expect, test } from 'bun:test';
import { isUniqueViolation } from './db';

describe('isUniqueViolation', () => {
  test('recognizes the PostgreSQL 23505 code', () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
    const error = Object.assign(new Error('duplicate key'), { code: '23505' });
    expect(isUniqueViolation(error)).toBe(true);
  });

  test('recognizes both SQLite constraint codes', () => {
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })).toBe(true);
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE' })).toBe(true);
  });

  test('rejects other constraint codes and non-string codes', () => {
    expect(isUniqueViolation({ code: '23502' })).toBe(false);
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })).toBe(false);
    expect(isUniqueViolation({ code: 23505 })).toBe(false);
    expect(isUniqueViolation(new Error('duplicate key'))).toBe(false);
  });

  test('rejects values that are not error objects', () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation('23505')).toBe(false);
    expect(isUniqueViolation(23505)).toBe(false);
    expect(isUniqueViolation({})).toBe(false);
  });
});
