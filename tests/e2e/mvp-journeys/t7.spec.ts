import type { JourneyRunContext } from '../journey-driver';
import { testJourneyAcrossViewports } from '../journey-driver';
import { runT7QuoteApproval } from './helpers/t7-quote';
import { runT1ContractCreditOrder } from './helpers/t1-contract-order';
import {
  runT7ArchiveDocument,
  runT7AuthorizationRevoke,
  runT7DirectorySearchPage,
  runT7Logout,
  runT7QueueDocument,
  runT7ReadQueuedReceipt,
} from './helpers/t7-platform';
import { runT7ComplaintQualitySteps } from './helpers/t7-quality';

async function executeT7(journey: JourneyRunContext): Promise<void> {
  const quote = await runT7QuoteApproval(journey);
  await runT1ContractCreditOrder(
    journey,
    {
      opportunityId: quote.opportunityId,
      customerId: quote.customerId,
      approvedQuoteId: quote.quoteId,
      approvedQuoteRevisionId: quote.revisionId,
      issuedSnapshotId: quote.issuedSnapshotId,
      quoteTotal: quote.quoteTotal,
      currency: quote.currency,
      opportunityName: quote.opportunityName,
      customerNumber: quote.customerNumber,
    },
    { orderNumberSuffix: '-D2' },
  );
  const queued = await runT7QueueDocument(journey, {
    quoteId: quote.quoteId,
    revisionId: quote.revisionId,
    customerId: quote.customerId,
  });
  await runT7ReadQueuedReceipt(journey, queued);
  await runT7ArchiveDocument(journey, queued.documentId);
  await runT7ComplaintQualitySteps(journey, quote);
  await runT7DirectorySearchPage(journey);
  await runT7AuthorizationRevoke(journey, queued.documentId);
  await runT7Logout(journey);
}

testJourneyAcrossViewports(process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full', 'T7', executeT7);
