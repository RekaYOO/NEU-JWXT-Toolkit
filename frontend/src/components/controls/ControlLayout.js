import React, { cloneElement, useId } from 'react';

export function ActionGroup({ children, className = '', equal = false, align = 'start', ...props }) {
  return (
    <div {...props} className={`control-actions ${className}`.trim()} data-align={align} data-equal={equal || undefined}>
      {children}
    </div>
  );
}

export function FieldGrid({ children, className = '', ...props }) {
  return <div {...props} className={`control-fields ${className}`.trim()}>{children}</div>;
}

export function ControlField({ label, wide, children }) {
  const generatedId = useId();
  const id = children.props.id || generatedId;
  return (
    <div className="control-field" data-wide={wide || undefined}>
      <label id={`${id}-label`} htmlFor={id}>{label}</label>
      {cloneElement(children, { id, 'aria-labelledby': `${id}-label` })}
    </div>
  );
}
