import { RowDataPacket } from 'mysql2';

export interface IPAddress extends RowDataPacket {
  id: number;
  address: string;
  hostname?: string;
  os?: string;
  last_seen: Date;
}

export interface Port extends RowDataPacket {
  id: number;
  ip_id: number;
  port: number;
  protocol: string;
  service?: string;
  status: string;
}

export interface ScanTask extends RowDataPacket {
  id: number;
  client_id: number;
  ip_range: string;
  blocklist?: string | null;
  assigned_at: Date;
  completed_at?: Date;
}

export interface Client extends RowDataPacket {
  id: number;
  name: string;
  token: string;
  last_seen: Date;
}

export interface IPReport extends RowDataPacket {
  id: number;
  client_id: number;
  ip_id: number;
  report_time: Date;
  data: string;
}
