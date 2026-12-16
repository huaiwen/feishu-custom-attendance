import type { BootstrapData } from '../types';
import { SeatMap } from '../components/SeatMap';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onNavigate?: (view: any) => void;
}

export function WorkstationsPage({ boot, onNavigate }: Props) {
  const manageRoom = boot.session.role === 'org_admin' || !!boot.session.managedLocationIds?.length;
  return <SeatMap boot={boot}
    onConfigure={manageRoom && onNavigate ? () => onNavigate('locations') : undefined}
    onMembers={boot.session.role !== 'user' && onNavigate ? () => onNavigate('users') : undefined}/>;
}
