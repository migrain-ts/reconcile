import { Link } from '@tanstack/react-router';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/shell/AppShell';
import { ChartBarIcon, WarningIcon } from '@/shell/icons';
import { CampaignList } from './CampaignList';

// Vue globale, Sources & imports and the campaign pages live in their own files (Task 21); Task 22 replaces Anomalies and Rapports.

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

export function AnomaliesPage() {
  return (
    <>
      <PageHeader title="Anomalies" description="Écarts détectés lors des rapprochements, à accepter ou écarter." />
      <EmptyState
        className="min-h-96"
        icon={<WarningIcon className="h-5 w-5" />}
        title="Aucune anomalie à traiter"
        description="Orphelins, doublons, écarts de montant ou de date apparaîtront ici après un rapprochement."
      />
    </>
  );
}

export function ReportsPage() {
  return (
    <>
      <PageHeader title="Rapports" description="Taux de rapprochement et exports par campagne." />
      <EmptyState
        className="min-h-96"
        icon={<ChartBarIcon className="h-5 w-5" />}
        title="Aucun rapport disponible"
        description="Le rapport d'une campagne est disponible dès la fin de son rapprochement."
      />
    </>
  );
}
