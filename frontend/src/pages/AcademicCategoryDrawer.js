import React from 'react';
import { Drawer, Empty, Segmented } from 'antd';
import { AppstoreOutlined, CheckOutlined, DownOutlined, RightOutlined } from '@ant-design/icons';
import { getAcademicCategoryLabel, getAcademicRuleDeficitText } from '../utils/academicReport';
import './AcademicCategoryDrawer.css';

const credits = value => String(Number(Number(value || 0).toFixed(2)));

function CreditRing({ earned, required, complete, children }) {
  const progress = required > 0 ? Math.min(1, Math.max(0, earned / required)) : 0;
  return <span aria-hidden className={`plan-ring${complete ? ' is-done' : ''}`}>
    {required > 0 && <svg viewBox="0 0 36 36" fill="none" strokeWidth="3">
      <circle cx="18" cy="18" r="15" stroke="currentColor" opacity=".13" />
      {progress > 0 && <circle cx="18" cy="18" r="15" stroke="currentColor" strokeLinecap="round"
        pathLength="100" strokeDasharray={`${progress * 100} 100`} transform="rotate(-90 18 18)" />}
    </svg>}
    {children || (complete ? <CheckOutlined /> : required <= 0 && <AppstoreOutlined />)}
  </span>;
}

export default function AcademicCategoryDrawer({ view, setView, tree, selected, expanded, onExpand, onChoose, deficits, total }) {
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
    const showCredits = !node.outside && (required > 0 || node.is_leaf || node.courses?.length > 0);
    const { title, nature, ancestors } = getAcademicCategoryLabel(node);
    const complete = !gap && node.is_completed && required > 0;
    const expandable = !gapsOnly && branch;
    const nested = !gapsOnly && depth > 0;
    const underParent = nested && Boolean(nature);
    const ring = <CreditRing earned={earned} required={required} complete={complete}>
      {expandable && (unfolded ? <DownOutlined /> : <RightOutlined />)}
    </CreditRing>;
    const toggle = () => onExpand(unfolded ? expanded.filter(key => key !== item.key) : [...expanded, item.key]);
    return <React.Fragment key={item.key}>
      {(!gapsOnly || gap) && <div className={`plan-node${chosen ? ' is-selected' : ''}${nested ? ' is-nested' : ''}`}
        style={{ '--plan-indent': `${gapsOnly ? 0 : Math.min(depth, 3) * 14}px` }}>
        {expandable && <button type="button" className="plan-node__expand" aria-expanded={unfolded}
          aria-label={`${unfolded ? '收起' : '展开'}${node.name}`} onClick={toggle}>
          {ring}
        </button>}
        <button type="button" className="plan-node__select" aria-pressed={chosen} onClick={() => onChoose(item)}>
          {!expandable && (nested ? <span className="plan-node__elbow" aria-hidden /> : ring)}
          <span className="plan-node__body">
            {underParent && <span className="plan-node__parent">{title}，</span>}
            <span className="plan-node__title">
              {!underParent && <strong>{title}</strong>}
              {nature && <span className="plan-node__nature">{nature}</span>}
              {underParent && <span className="plan-node__count">{item.courseCount} 门课程</span>}
              {chosen && <CheckOutlined aria-hidden />}
            </span>
            {!underParent && <span className="plan-node__meta">
              {gapsOnly && ancestors && <span className="plan-node__path">{ancestors}</span>}
              <span className="plan-node__count">{item.courseCount} 门课程</span>
            </span>}
          </span>
          <span className="plan-node__numbers">
            {showCredits && <span className="plan-node__ratio" aria-label={`已修和已选 ${credits(earned)} 学分，要求 ${credits(required)} 学分`}>
              <b>{credits(earned)}</b><span> / </span>{credits(required)}
            </span>}
            {gap && <span className="plan-node__gap">{getAcademicRuleDeficitText(gap)}</span>}
            {complete && <span className="plan-node__done">已完成</span>}
          </span>
        </button>
      </div>}
      {branch && (gapsOnly || unfolded) && item.children.map(child => renderNode(child, depth + 1))}
    </React.Fragment>;
  };

  return <Drawer title="课程类别" placement="bottom" height="min(84dvh, 760px)" open={Boolean(view)}
    onClose={() => setView(null)} rootClassName="plan-category-sheet">
    <div className="plan-category-sheet__controls">
      <Segmented value={view || 'tree'} onChange={setView} options={[
        { value: 'tree', label: '全部类别' }, { value: 'gaps', label: <>有缺口 <b>{gaps.size}</b></> },
      ]} />
      <button className="plan-category-sheet__all" type="button" aria-label={`全部课程 ${total} 门`} onClick={() => onChoose(null)}>
        全部课程<RightOutlined />
      </button>
    </div>
    <div key={view} className="plan-category-sheet__list">
      {gapsOnly && !gaps.size ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无类别缺口" /> : tree.map(item => renderNode(item))}
    </div>
  </Drawer>;
}
