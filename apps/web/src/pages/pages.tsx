import { Link } from '@tanstack/react-router';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/shell/AppShell';
import { ChartBarIcon, FileUploadIcon, WarningIcon } from '@/shell/icons';
import { CampaignList } from './CampaignList';

// Tasks 21-22 replace the placeholder bodies; each page already renders inside the shell.

export function OverviewPage() {
  return (
    <>
      <PageHeader title="Vue globale" description="Suivez vos campagnes de rapprochement bancaire." />
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 p-4 sm:p-5">
          {/* CardTitle renders an h3; this section sits right under the page h1. */}
          <h2 className="text-base font-semibold leading-none tracking-tight text-foreground">Campagnes récentes</h2>
          <Link to="/campagnes" className="-my-3 -mr-3 inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30">
            Voir tout
          </Link>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-5 sm:pt-0">
          <CampaignList limit={5} />
        </CardContent>
      </Card>
    </>
  );
}

export function CampaignsPage() {
  return (
    <>
      <PageHeader title="Campagnes" description="Chaque campagne rapproche un grand livre et un relevé bancaire." />
      <Card>
        <CardContent className="p-4 sm:p-5">
          <CampaignList limit={100} />
        </CardContent>
      </Card>
    </>
  );
}

export function SourcesPage() {
  return (
    <>
      <PageHeader title="Sources & imports" description="Profils de source et fichiers importés dans vos campagnes." />
      <EmptyState
        className="min-h-96"
        icon={<FileUploadIcon className="h-5 w-5" />}
        title="Aucun fichier importé"
        description="Les relevés bancaires et grands livres importés apparaîtront ici, avec leur statut."
      />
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
