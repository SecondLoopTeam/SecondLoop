import { describe } from 'vitest';
import { createInMemorySecretVault, describeSecretVaultPortContract } from './secret-vault.suite.js';

/**
 * The reference in-memory secret vault is the suite's own regression target: if a contract
 * assertion cannot be satisfied by a correct implementation, it is the assertion that is wrong.
 */
describe('SecretVaultPort contract suite vs. in-memory reference', () => {
  describeSecretVaultPortContract('in-memory reference', () => createInMemorySecretVault());
});
