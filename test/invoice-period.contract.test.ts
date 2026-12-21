import { it } from 'node:test';
import { contract } from './invoice-period.contract.ts';
import { defaultInvoicePeriod } from '../src/invoice-panels.ts';

it('defaults invoices to the local Monday through the reference day', () => contract({ defaultInvoicePeriod }));
