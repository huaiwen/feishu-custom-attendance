import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Building2, Search, CheckSquare, Square } from 'lucide-react';

export interface DirDepartment {
  id: string;
  name: string;
  parentId?: string;
  memberCount?: number;
}

export interface DirUser {
  openId: string;
  name: string;
  avatarUrl?: string;
  departmentIds?: string[];
  departmentPath?: string;
  employeeNo?: string;
  jobTitle?: string;
  imported?: boolean;
}

interface TreeNode {
  id: string;
  name: string;
  children: TreeNode[];
  directUsers: DirUser[];
  allUsers: DirUser[]; // deduplicated by openId across this dept + descendants
  unimportedIds: string[]; // deduplicated unimported openIds in subtree
}

function TriCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate);
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={e => onChange(e.target.checked)}
      onClick={e => e.stopPropagation()}
      style={{ width: 15, height: 15, accentColor: 'var(--lark-blue)', cursor: disabled ? 'default' : 'pointer', flexShrink: 0 }}
    />
  );
}

function buildOrgTree(departments: DirDepartment[], users: DirUser[]): TreeNode[] {
  const deptMap = new Map<string, { id: string; name: string; parentId: string; children: string[]; directUsers: DirUser[] }>();
  for (const d of departments || []) {
    deptMap.set(d.id, { id: d.id, name: d.name, parentId: d.parentId || '', children: [], directUsers: [] });
  }

  const rootIds: string[] = [];
  for (const d of deptMap.values()) {
    if (d.parentId && d.parentId !== '0' && d.parentId !== d.id && deptMap.has(d.parentId)) {
      deptMap.get(d.parentId)!.children.push(d.id);
    } else {
      rootIds.push(d.id);
    }
  }

  const unassignedUsers: DirUser[] = [];
  for (const u of users || []) {
    const matchedDepts = (u.departmentIds || []).filter(did => deptMap.has(did));
    if (matchedDepts.length === 0) {
      unassignedUsers.push(u);
    } else {
      for (const did of matchedDepts) {
        deptMap.get(did)!.directUsers.push(u);
      }
    }
  }

  const visited = new Set<string>();
  const assemble = (deptId: string): TreeNode => {
    visited.add(deptId);
    const raw = deptMap.get(deptId)!;
    const children = raw.children
      .filter(cid => !visited.has(cid))
      .map(assemble)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    const directUsers = [...raw.directUsers].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

    const userById = new Map<string, DirUser>();
    for (const u of directUsers) userById.set(u.openId, u);
    for (const child of children) {
      for (const u of child.allUsers) userById.set(u.openId, u);
    }
    const allUsers = [...userById.values()];
    const unimportedIds = allUsers.filter(u => !u.imported).map(u => u.openId);

    return {
      id: raw.id,
      name: raw.name,
      children,
      directUsers,
      allUsers,
      unimportedIds,
    };
  };

  const roots = rootIds
    .filter(id => !visited.has(id))
    .map(assemble)
    .filter(node => node.allUsers.length > 0 || node.children.length > 0)
    .sort((a, b) => b.allUsers.length - a.allUsers.length || a.name.localeCompare(b.name, 'zh-CN'));

  if (unassignedUsers.length > 0) {
    const sorted = [...unassignedUsers].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    roots.push({
      id: '__no_dept__',
      name: '未分配部门',
      children: [],
      directUsers: sorted,
      allUsers: sorted,
      unimportedIds: sorted.filter(u => !u.imported).map(u => u.openId),
    });
  }

  return roots;
}

function filterTree(nodes: TreeNode[], query: string): TreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;

  const visit = (node: TreeNode): TreeNode | null => {
    const deptMatches = node.name.toLowerCase().includes(q);
    if (deptMatches) return node;

    const matchedChildren = node.children.map(visit).filter(Boolean) as TreeNode[];
    const matchedDirect = node.directUsers.filter(u =>
      `${u.name} ${u.employeeNo || ''} ${u.jobTitle || ''} ${u.departmentPath || ''}`.toLowerCase().includes(q),
    );
    if (matchedChildren.length === 0 && matchedDirect.length === 0) return null;

    const userById = new Map<string, DirUser>();
    for (const u of matchedDirect) userById.set(u.openId, u);
    for (const c of matchedChildren) {
      for (const u of c.allUsers) userById.set(u.openId, u);
    }
    const allUsers = [...userById.values()];
    return {
      ...node,
      children: matchedChildren,
      directUsers: matchedDirect,
      allUsers,
      unimportedIds: allUsers.filter(u => !u.imported).map(u => u.openId),
    };
  };

  return nodes.map(visit).filter(Boolean) as TreeNode[];
}

interface OrgTreePickerProps {
  departments: DirDepartment[];
  users: DirUser[];
  selectedOpenIds: string[];
  onChange: (next: string[]) => void;
}

export function OrgTreePicker({ departments, users, selectedOpenIds, onChange }: OrgTreePickerProps) {
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const tree = useMemo(() => buildOrgTree(departments, users), [departments, users]);
  const visibleTree = useMemo(() => filterTree(tree, search), [tree, search]);

  // Expand root nodes by default when directory loads
  useEffect(() => {
    const initial = new Set<string>();
    for (const root of tree) {
      initial.add(root.id);
      if (tree.length <= 2) {
        for (const child of root.children) initial.add(child.id);
      }
    }
    setExpanded(initial);
  }, [tree]);

  const selectedSet = useMemo(() => new Set(selectedOpenIds), [selectedOpenIds]);
  const visibleUnimportedIds = useMemo(() => {
    const out = new Set<string>();
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        for (const id of n.unimportedIds) out.add(id);
        walk(n.children);
      }
    };
    walk(visibleTree);
    return [...out];
  }, [visibleTree]);

  const toggleIds = (ids: string[], check: boolean) => {
    const next = new Set(selectedOpenIds);
    for (const id of ids) {
      if (check) next.add(id);
      else next.delete(id);
    }
    onChange([...next]);
  };

  const toggleExpand = (id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const collectAllDeptIds = (nodes: TreeNode[]): string[] => {
    const out: string[] = [];
    const walk = (list: TreeNode[]) => {
      for (const n of list) {
        out.push(n.id);
        walk(n.children);
      }
    };
    walk(nodes);
    return out;
  };

  const renderNode = (node: TreeNode, depth: number) => {
    const isSearching = Boolean(search.trim());
    const isOpen = isSearching || expanded.has(node.id);
    const totalCount = node.allUsers.length;
    const unimportedCount = node.unimportedIds.length;
    const selectedInSubtree = node.unimportedIds.filter(id => selectedSet.has(id)).length;
    const allSelected = unimportedCount > 0 && selectedInSubtree === unimportedCount;
    const partiallySelected = selectedInSubtree > 0 && selectedInSubtree < unimportedCount;
    const allAlreadyImported = totalCount > 0 && unimportedCount === 0;

    return (
      <div key={node.id}>
        <div
          onClick={() => toggleExpand(node.id)}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 10px',
            paddingLeft: 10 + depth * 18,
            borderRadius: 6,
            cursor: 'pointer',
            background: depth === 0 ? 'var(--bg-sidebar)' : 'transparent',
            marginTop: depth === 0 ? 4 : 1,
          }}
        >
          <span style={{ color: 'var(--ink-tertiary)', display: 'inline-flex', width: 14, flexShrink: 0 }}>
            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>

          <TriCheckbox
            checked={allAlreadyImported || allSelected}
            indeterminate={partiallySelected}
            disabled={allAlreadyImported}
            ariaLabel={`选择部门 ${node.name}`}
            onChange={next => toggleIds(node.unimportedIds, next)}
          />

          <Building2 size={14} color="var(--lark-blue)" style={{ flexShrink: 0 }} />
          <span style={{ fontWeight: depth === 0 ? 600 : 500, fontSize: 13, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {node.name}
          </span>

          {allAlreadyImported ? (
            <span className="ud-tag green" style={{ fontSize: 11 }}>已全导入 ({totalCount})</span>
          ) : (
            <span style={{ fontSize: 11, color: selectedInSubtree > 0 ? 'var(--lark-blue)' : 'var(--ink-secondary)', whiteSpace: 'nowrap' }} className="tabular">
              {selectedInSubtree > 0 ? `已选 ${selectedInSubtree} / ` : ''}可导 {unimportedCount} · 共 {totalCount}
            </span>
          )}
        </div>

        {isOpen && (
          <div>
            {node.children.map(child => renderNode(child, depth + 1))}
            {node.directUsers.map(u => {
              const checked = Boolean(u.imported) || selectedSet.has(u.openId);
              return (
                <label
                  key={`${node.id}:${u.openId}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    paddingLeft: 32 + (depth + 1) * 18,
                    borderRadius: 6,
                    cursor: u.imported ? 'default' : 'pointer',
                    opacity: u.imported ? 0.65 : 1,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={Boolean(u.imported)}
                    onChange={e => toggleIds([u.openId], e.target.checked)}
                    style={{ width: 15, height: 15, accentColor: 'var(--lark-blue)', flexShrink: 0 }}
                  />
                  <div className="lark-avatar sm" style={{ width: 24, height: 24, fontSize: 11 }}>
                    {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name.slice(0, 1)}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                      <span>{u.name}</span>
                      {u.imported && <span className="ud-tag green" style={{ fontSize: 10 }}>已在名单</span>}
                    </div>
                    {(u.employeeNo || u.jobTitle) && (
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                        {[u.employeeNo, u.jobTitle].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div>
      <div style={{ position: 'relative', marginBottom: 10 }}>
        <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--ink-tertiary)' }} />
        <input
          className="ud-input"
          style={{ paddingLeft: 30 }}
          placeholder="搜索部门或成员姓名…"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 10, fontSize: 12 }}>
        <button
          type="button"
          className="ud-btn sm"
          disabled={visibleUnimportedIds.length === 0}
          onClick={() => toggleIds(visibleUnimportedIds, true)}
        >
          <CheckSquare size={13} />{search.trim() ? '全选当前搜索结果' : '全选未导入'}（{visibleUnimportedIds.length}）
        </button>
        <button
          type="button"
          className="ud-btn sm"
          disabled={selectedOpenIds.length === 0}
          onClick={() => onChange([])}
        >
          <Square size={13} />清空
        </button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button type="button" className="ud-btn text sm" onClick={() => setExpanded(new Set(collectAllDeptIds(tree)))}>
            全部展开
          </button>
          <button type="button" className="ud-btn text sm" onClick={() => setExpanded(new Set())}>
            收起
          </button>
        </div>
      </div>

      {visibleTree.length === 0 ? (
        <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-secondary)', fontSize: 13 }}>
          未找到匹配的部门或成员
        </div>
      ) : (
        <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 6 }}>
          {visibleTree.map(root => renderNode(root, 0))}
        </div>
      )}
    </div>
  );
}
