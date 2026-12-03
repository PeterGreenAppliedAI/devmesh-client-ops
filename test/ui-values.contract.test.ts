import { it } from 'node:test';
import { contract } from './ui-values.contract.ts';
import * as values from '../src/ui-values.ts';

it('uses the shared calendar and status vocabulary', () => contract(values));
