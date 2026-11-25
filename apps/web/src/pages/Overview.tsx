import { Link } from '@tanstack/react-router';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { PageHeader } from '@/shell/AppShell';
import { CampaignList } from './CampaignList';

/** Vue globale: the campaigns with their match rate (share of imported transactions matched). */
export function OverviewPage() {
  return (
    <>
      <PageHeader
        title="Vue globale"
        description="Suivez vos campagnes de rapprochement bancaire."
        actions={
          <Link to="/campagnes/nouvelle" className={buttonVariants()}>
            Nouvelle campagne
          </Link>
        }
      />
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 p-4 sm:p-5">
          {/* CardTitle renders an h3; this section sits right under the page h1. */}
          <h2 className="text-base font-semibold leading-none tracking-tight text-foreground">Vos campagnes</h2>
          <Link to="/campagnes" className="-my-3 -mr-3 inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30">
            Voir tout
          </Link>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-5 sm:pt-0">
          <CampaignList limit={10} showRate />
        </CardContent>
      </Card>
    </>
  );
}
