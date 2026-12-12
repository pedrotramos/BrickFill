import { Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';
import { Check, Minus } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { ABILITIES, ROLE_ORDER, roleAllows } from './team-model';

/** What each role lets a person do: a read-only matrix, so people know what to ask for (ui-spec §4.10). */
export function RoleMatrix() {
  const { t } = useTranslation();
  return (
    <Card className="gap-3 py-5" data-testid="team-matrix">
      <CardHeader className="px-5">
        <CardTitle className="text-sm font-semibold">{t('team:matrix.heading')}</CardTitle>
        <p className="text-xs text-muted-foreground">{t('team:matrix.description')}</p>
      </CardHeader>
      <CardContent
        aria-label={t('team:matrix.heading')}
        className="overflow-x-auto px-5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        role="region"
        tabIndex={0}
      >
        <table className="w-full min-w-[34rem] border-collapse text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-2 pr-3 font-medium" scope="col">
                {t('team:matrix.ability')}
              </th>
              {ROLE_ORDER.map((role) => (
                <th className="px-2 py-2 text-center font-medium" key={role} scope="col">
                  {t(`team:roles.${role}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {ABILITIES.map((ability) => (
              <tr key={ability.id}>
                <th className="py-2.5 pr-3 text-left font-normal" scope="row">
                  {t(`team:matrix.abilities.${ability.id}`)}
                </th>
                {ROLE_ORDER.map((role) => {
                  const allowed = roleAllows(role, ability.id);
                  return (
                    <td className="px-2 py-2.5 text-center" data-allowed={allowed} key={role}>
                      {allowed ? (
                        <Check aria-hidden className="mx-auto h-4 w-4 text-success" />
                      ) : (
                        <Minus aria-hidden className="mx-auto h-4 w-4 text-muted-foreground/60" />
                      )}
                      <span className="sr-only">
                        {allowed ? t('team:matrix.allowed') : t('team:matrix.notAllowed')}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  );
}
