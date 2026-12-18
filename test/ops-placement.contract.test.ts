import { it } from 'node:test';
import { contract } from './ops-placement.contract.ts';
import { resolvePlacement } from '../src/ops-placement.ts';

it('resolves chat creation scope from the visible stored hierarchy', () => contract({ resolvePlacement }));
