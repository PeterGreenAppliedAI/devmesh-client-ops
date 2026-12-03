import { it } from 'node:test';
import { compileSearch } from '../src/search-text.ts';
import { contract } from './search-text.contract.ts';

it('matches literal workspace phrases and quotes their first occurrence', () => contract({ compileSearch }));
