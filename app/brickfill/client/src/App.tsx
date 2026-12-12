import { createBrowserRouter, Navigate, RouterProvider, useLocation, useParams } from 'react-router';
import { AppConfigProvider } from './components/AppConfigProvider';
import { AppShell } from './components/AppShell/AppShell';
import { legacyTarget, LEGACY_REDIRECTS } from './components/AppShell/navigation';
import { AuditPage } from './pages/AuditPage';
import { CatalogPage } from './pages/CatalogPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { OverviewPage } from './pages/OverviewPage';
import { BatchPage } from './pages/review/BatchPage';
import { ReviewIndexPage } from './pages/review/ReviewIndexPage';
import { WorkstationPage } from './pages/review/WorkstationPage';
import { RulesPage } from './pages/rules/RulesPage';
import { RunsPage } from './pages/RunsPage';
import { TeamPage } from './pages/TeamPage';
import { TemplateEditorPage } from './pages/rules/TemplateEditorPage';

/** One workstation instance per product: open edits, drafts and filters never carry over to the next product. */
function WorkstationRoute() {
  const { ean = '' } = useParams();
  return <WorkstationPage key={ean} />;
}

/** One editor instance per template: a draft never carries over to another template. */
function TemplateRoute() {
  const { id = 'new' } = useParams();
  return <TemplateEditorPage key={id} />;
}

/** An old 0.4.x address: replaced by its new one, query and hash kept (ui-spec §3.1, kept for all of 1.x). */
function LegacyRedirect() {
  const location = useLocation();
  const target = legacyTarget(location.pathname, location.search, location.hash);
  return target ? <Navigate replace to={target} /> : <NotFoundPage />;
}

const router = createBrowserRouter([
  {
    element: <AppShell />,
    children: [
      { path: '/', element: <OverviewPage /> },
      { path: '/review', element: <ReviewIndexPage /> },
      { path: '/review/batch', element: <BatchPage /> },
      { path: '/review/:ean', element: <WorkstationRoute /> },
      { path: '/catalog', element: <CatalogPage /> },
      { path: '/runs', element: <RunsPage /> },
      { path: '/runs/:requestId', element: <RunsPage /> },
      { path: '/rules', element: <RulesPage /> },
      { path: '/rules/templates/:id', element: <TemplateRoute /> },
      { path: '/rules/:categoryId', element: <RulesPage /> },
      { path: '/team', element: <TeamPage /> },
      { path: '/audit', element: <AuditPage /> },
      ...LEGACY_REDIRECTS.map((redirect) => ({ path: redirect.from, element: <LegacyRedirect /> })),
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);

export default function App() {
  return (
    <AppConfigProvider>
      <RouterProvider router={router} />
    </AppConfigProvider>
  );
}
