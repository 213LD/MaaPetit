export interface RadiantCatchAgentEvent {
  v: 1;
  event_id: string;
  kind: 'fishing.radiant_catch';
  occurred_at: string;
  instance_id: string;
  data: {
    mode: 'coastal';
    fish_name: string | null;
    cast_index: number | null;
  };
}
