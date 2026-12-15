import { it } from 'node:test';
import { contract } from './record-labels.contract.ts';
import { collisionIds, numberedLabel } from '../src/record-labels.ts';

it('identifies coincident records and formats their stable references', () => contract({ collisionIds, numberedLabel }));
