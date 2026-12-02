import type { CommercialController } from './controller';
import { noteCommercialSourceRead } from './read-owner';
export function startCommercialOpportunityLoad(
  controller: Pick<CommercialController, 'permissions' | 'api' | 'opportunities'> &
    Partial<
      Pick<
        CommercialController,
        'opportunityNextCursor' | 'opportunityTotal' | 'opportunitySummary'
      >
    >,
  failures: string[],
) {
  return controller.permissions.has('opportunity:read')
    ? (controller.api
        .listOpportunityPage?.('', undefined, 100)
        .then((page) => {
          controller.opportunities = page.items;
          controller.opportunityNextCursor = page.nextCursor;
          controller.opportunityTotal = page.total;
          controller.opportunitySummary = page.summary;
          noteCommercialSourceRead(controller, '/api/v1/opportunities');
        })
        .catch(() => {
          controller.opportunities = [];
          failures.push('商机');
        }) ??
        controller.api
          .listOpportunities()
          .then((value) => {
            controller.opportunities = value;
            controller.opportunityNextCursor = null;
            controller.opportunityTotal = value.length;
            controller.opportunitySummary = {
              active: 0,
              overdue: 0,
              closingSoon: 0,
              customerMissing: 0,
            };
            noteCommercialSourceRead(controller, '/api/v1/opportunities');
          })
          .catch(() => {
            controller.opportunities = [];
            failures.push('商机');
          }))
    : Promise.resolve();
}
