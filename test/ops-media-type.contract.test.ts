import { it } from 'node:test';
import { contract } from './ops-media-type.contract.ts';
import { acceptsOpsContentType } from '../src/ops-media-type.ts';

it('accepts a single JSON media type with an optional well-formed UTF-8 charset', () => contract({ acceptsOpsContentType }));
