import React, { useState } from 'react';
import { Drawer, Empty, Segmented } from 'antd';
import { CheckOutlined, DownOutlined, RightOutlined } from '@ant-design/icons';
import { getAcademicRuleDeficitText } from '../utils/academicReport';
import './AcademicCategoryDrawer.css';

const credits = value => String(Number(Number(value || 0).toFixed(2)));

export default function AcademicCategoryDrawer({ open, onClose, tree, selected, expanded, onExpand, onChoose, deficits, total }) {
  const [view, setView] = useState('tree');
  const gapsOnly = view === 'gaps';
  const expandedKeys = new Set(expanded);
  const gaps = new Map(deficits.map(item => [item.wid, item]));

  const renderNode = (item, depth = 0) => {
    const node = item.data;
    const branch = Boolean(item.children?.length);
    const unfolded = expandedKeys.has(item.key);
    const chosen = selected === item.key;
    const gap = gaps.get(item.key);
    const earned = Number(node.earned_credits || 0);
    const required = Number(node.required_credits || 0);
    const showCredits = required > 0 || node.is_leaf || node.courses?.length > 0;
    const ancestors = node.path_array?.slice(0, -1).join(' / ');
    const toggle = () => onExpand(unfolded ? expanded.filter(key => key !== item.key) : [...expanded, item.key]);
    return <React.Fragment key={item.key}>
      {(!gapsOnly || gap) && <div className={`plan-node${chosen ? ' is-selected' : ''}${!gapsOnly && branch ? ' is-branch' : ''}`}
        style={{ '--plan-indent': `${gapsOnly ? 0 : Math.min(depth, 3) * 16}px` }}>
        {!gapsOnly && branch && <button type="button" className="plan-node__expand" aria-expanded={unfolded}
          aria-label={`${unfolded ? '收起' : '展开'}${node.name}`} onClick={toggle}>
          {unfolded ? <DownOutlined /> : <RightOutlined />}
        </button>}
        <button type="button" className="plan-node__select" aria-pressed={chosen} onClick={() => onChoose(item)}>
          {gapsOnly && ancestors && <small className="plan-node__path">{ancestors}</small>}
          <span className="plan-node__title"><strong>{node.name}</strong>{chosen && <CheckOutlined />}</span>
          {showCredits && <span className="plan-node__ratio" aria-label={`已修和已选 ${credits(earned)} 学分，要求 ${credits(required)} 学分`}>
            <b>{credits(earned)}</b> / {credits(required)}
          </span>}
          <span className="plan-node__meta">
            <span>{item.courseCount} 门</span>
            {required > 0 && <span className="plan-node__track" aria-hidden><span style={{ width: `${Math.min(100, Math.max(0, earned / required * 100))}%` }} /></span>}
            {gap && <span className="plan-node__gap">{getAcademicRuleDeficitText(gap)}</span>}
            {!gap && node.is_completed && required > 0 && <span className="plan-node__done">已完成</span>}
          </span>
        </button>
      </div>}
      {branch && (gapsOnly || unfolded) && item.children.map(child => renderNode(child, depth + 1))}
    </React.Fragment>;
  };

  return <Drawer title="选择课程类别" placement="bottom" height="min(84dvh, 760px)" open={open}
    onClose={onClose} rootClassName="plan-category-sheet" afterOpenChange={visible => { if (!visible) setView('tree'); }}>
    <div className="plan-category-sheet__controls">
      <Segmented block value={view} onChange={setView} options={[
        { value: 'tree', label: '全部类别' }, { value: 'gaps', label: `有缺口 ${gaps.size}` },
      ]} />
      <button className="plan-category-sheet__all" type="button" aria-pressed={selected == null} onClick={() => onChoose(null)}>
        全部课程 <span>{total} 门</span>{selected == null && <CheckOutlined />}
      </button>
    </div>
    <div key={view} className={`plan-category-sheet__list${!gapsOnly && tree.some(item => item.children?.length) ? ' has-branches' : ''}`}>
      {gapsOnly && !gaps.size ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无类别缺口" /> : tree.map(item => renderNode(item))}
    </div>
  </Drawer>;
}
