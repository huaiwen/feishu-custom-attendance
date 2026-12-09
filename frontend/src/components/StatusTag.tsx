import React from 'react';

const STATUS_MAP: Record<string, { label: string; tone: string }> = {
  normal: { label: '正常', tone: 'green' },
  online: { label: '在线', tone: 'green' },
  late: { label: '晚到', tone: 'amber' },
  early: { label: '提前下线', tone: 'amber' },
  missing: { label: '未上线', tone: 'red' },
  pending: { label: '待上线', tone: 'gray' },
  on_leave: { label: '已请假', tone: 'blue' },
  in_class: { label: '上课中', tone: 'teal' },
  exempt: { label: '免登', tone: 'purple' },
  approved: { label: '已通过', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
  APPROVED: { label: '已通过', tone: 'green' },
  PENDING: { label: '审批中', tone: 'blue' },
  REJECTED: { label: '已拒绝', tone: 'red' },
  CANCELED: { label: '已撤回', tone: 'gray' },
  REVERTED: { label: '已撤销', tone: 'gray' },
  DELETED: { label: '已停用', tone: 'gray' },
};

export function StatusTag({ status, text }: { status: string; text?: string }) {
  const info = STATUS_MAP[status] || { label: status, tone: 'gray' };
  return <span className={`ud-tag ${info.tone}`}>{text || info.label}</span>;
}
