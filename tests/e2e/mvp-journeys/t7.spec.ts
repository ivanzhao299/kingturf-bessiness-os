import type { JourneyRunContext } from '../journey-driver';
import { testJourneyAcrossViewports } from '../journey-driver';
import { runT7QuoteApproval } from './helpers/t7-quote';
import {
  runT7ArchiveDocument,
  runT7AuthorizationRevoke,
  runT7DirectorySearchPage,
  runT7Logout,
  runT7QueueDocument,
  runT7ReadQueuedReceipt,
} from './helpers/t7-platform';
import { runT7ComplaintQualitySteps } from './helpers/t7-quality';
import { runT7DirectoryPagination } from './helpers/t7-directory-pagination';

async function executeT7(journey: JourneyRunContext): Promise<void> {
  const quote = await runT7QuoteApproval(journey);
  const queued = await runT7QueueDocument(journey, {
    quoteId: quote.quoteId,
    customerId: quote.customerId,
  });
  await runT7ReadQueuedReceipt(journey, queued);
  await runT7ArchiveDocument(journey, queued.documentId);
  await runT7ComplaintQualitySteps(journey, quote);
  await runT7DirectorySearchPage(journey);
  await runT7DirectoryPagination(journey);
  await runT7AuthorizationRevoke(journey, queued.documentId);
  await runT7Logout(journey);
}

testJourneyAcrossViewports('mvp-full', 'T7', executeT7);
