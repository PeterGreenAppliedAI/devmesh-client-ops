import { it } from 'node:test';
import { contract } from './task-notes.contract.ts';
import { parseTask } from '../src/model.ts';

it('keeps legacy tasks intact and validates and orders dated task notes', () => contract({ parseTask }));
