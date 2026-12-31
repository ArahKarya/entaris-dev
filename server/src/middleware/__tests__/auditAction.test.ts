import { describe, expect, it } from 'vitest';
import { auditedStep } from '../auditAction';

describe('auditedStep', () => {
  it.each([
    ['POST', '/api/fixed-assets/import/check'],
    ['POST', '/api/fixed-assets/import/check/?x=1'],
    ['POST', '/api/notifications/read-all'],
    ['GET', '/api/fixed-assets'],
  ])('keeps no row of %s %s, which changes no data', (method, url) => {
    expect(auditedStep(method, url)).toBeNull();
  });

  it('keeps the import itself, and any other step named check', () => {
    expect(auditedStep('POST', '/api/fixed-assets/import')).toEqual({ action: 'CREATE' });
    expect(auditedStep('POST', '/api/other/import/check')).toEqual({ action: 'CREATE' });
  });
});
