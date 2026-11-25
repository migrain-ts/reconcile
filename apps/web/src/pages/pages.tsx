import { Link } from '@tanstack/react-router';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { PageHeader } from '@/shell/AppShell';
import { CampaignList } from './CampaignList';

// The other pages live in their own files (Overview, Sources, CampaignNew/Detail, Transactions, Anomalies, Reports).

export function CampaignsPage() {
  return (
    <>
      <PageHeader
        title="Campagnes"
        description="Chaque campagne rapproche un grand livre et un relevé bancaire."
        actions={
          <Link to="/campagnes/nouvelle" className={buttonVariants()}>
            Nouvelle campagne
          </Link>
        }
      />
      <Card>
        <CardContent className="p-4 sm:p-5">
          <CampaignList limit={100} />
        </CardContent>
      </Card>
    </>
  );
}
