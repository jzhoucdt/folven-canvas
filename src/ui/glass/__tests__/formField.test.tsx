// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { FormField, useFieldErrors } from '../index';

afterEach(() => {
  cleanup();
});

describe('FormField', () => {
  it('generates stable useId() IDs and wires htmlFor, aria-invalid, and aria-describedby', () => {
    const { rerender } = render(
      <FormField label="手机号" description="支持中国大陆或国际区号" required>
        <input className="ink-glass-input" type="tel" />
      </FormField>,
    );

    const input = screen.getByLabelText('手机号');
    const initialId = input.id;
    expect(initialId).toBeTruthy();
    expect(input.getAttribute('aria-required')).toBe('true');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(input.getAttribute('aria-describedby')).toBe(`${initialId}-description`);
    expect(document.getElementById(`${initialId}-description`)?.textContent).toBe('支持中国大陆或国际区号');

    rerender(
      <FormField label="手机号" description="支持中国大陆或国际区号" error="请输入有效的手机号" required>
        <input className="ink-glass-input" type="tel" />
      </FormField>,
    );

    expect(input.id).toBe(initialId);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(`${initialId}-description ${initialId}-error`);
    const alert = screen.getByRole('alert');
    expect(alert.id).toBe(`${initialId}-error`);
    expect(alert.textContent).toBe('请输入有效的手机号');
  });

  it('merges and deduplicates existing child aria-describedby with describedBy, description, and error IDs', () => {
    render(
      <div>
        <span id="ext-hint">External hint</span>
        <FormField
          id="email-field"
          label="邮箱"
          description="用于找回密码"
          describedBy="ext-hint shared-note"
          error="请输入邮箱"
        >
          <input className="ink-glass-input" aria-describedby="ext-hint child-hint" />
        </FormField>
      </div>,
    );

    const input = screen.getByLabelText('邮箱');
    expect(input.id).toBe('email-field');
    expect(input.getAttribute('aria-describedby')).toBe(
      'ext-hint child-hint shared-note email-field-description email-field-error',
    );
  });

  it('supports render-prop children and optional announceError=false for secondary errors', () => {
    render(
      <FormField label="短信验证码" error="请输入短信验证码" announceError={false}>
        {(controlProps) => (
          <div>
            <input {...controlProps} className="ink-glass-input" />
            <button type="button">获取验证码</button>
          </div>
        )}
      </FormField>,
    );

    const input = screen.getByLabelText('短信验证码');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const errorId = input.getAttribute('aria-describedby');
    expect(errorId).toBeTruthy();
    const errorNode = document.getElementById(errorId!);
    expect(errorNode?.textContent).toBe('请输入短信验证码');
    expect(errorNode?.getAttribute('role')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

type DemoFields = 'phone' | 'code';

function DemoForm() {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const {
    fieldErrors,
    formError,
    setFieldErrors,
    clearFieldError,
    clearAllErrors,
    setFormError,
    registerField,
    isPrimaryError,
  } = useFieldErrors<DemoFields>();

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const next: Partial<Record<DemoFields, string>> = {};
        if (!phone.trim()) next.phone = '请输入手机号';
        if (!code.trim()) next.code = '请输入短信验证码';
        if (Object.keys(next).length > 0) {
          setFieldErrors(next, { focusFirst: true, fieldOrder: ['phone', 'code'] });
        } else {
          clearAllErrors();
        }
      }}
    >
      <FormField label="手机号" error={fieldErrors.phone} announceError={isPrimaryError('phone')}>
        <input
          ref={registerField('phone')}
          value={phone}
          onChange={(event) => {
            setPhone(event.currentTarget.value);
            clearFieldError('phone');
          }}
        />
      </FormField>
      <FormField label="短信验证码" error={fieldErrors.code} announceError={isPrimaryError('code')}>
        <input
          ref={registerField('code')}
          value={code}
          onChange={(event) => {
            setCode(event.currentTarget.value);
            clearFieldError('code');
          }}
        />
      </FormField>
      {formError && <div role="alert">{formError}</div>}
      <button type="submit">提交</button>
      <button type="button" onClick={() => setFormError('服务暂不可用')}>触发服务错误</button>
    </form>
  );
}

describe('useFieldErrors', () => {

  it('sets per-field errors, focuses the first invalid control, announces one alert, and clears errors on change', () => {
    render(<DemoForm />);

    const phoneInput = screen.getByLabelText('手机号');
    const codeInput = screen.getByLabelText('短信验证码');

    fireEvent.click(screen.getByRole('button', { name: '提交' }));

    expect(document.activeElement).toBe(phoneInput);
    expect(phoneInput.getAttribute('aria-invalid')).toBe('true');
    expect(codeInput.getAttribute('aria-invalid')).toBe('true');

    // Only the first invalid field announces via role="alert"; both have visible linked error text.
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toBe('请输入手机号');
    expect(document.getElementById(codeInput.getAttribute('aria-describedby')!)?.textContent).toBe('请输入短信验证码');

    // Editing phone clears only phone's error; code remains invalid.
    fireEvent.change(phoneInput, { target: { value: '13800138000' } });
    expect(phoneInput.getAttribute('aria-invalid')).toBeNull();
    expect(phoneInput.getAttribute('aria-describedby')).toBeNull();
    expect(codeInput.getAttribute('aria-invalid')).toBe('true');

    // Submitting again focuses the remaining invalid control (code).
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(document.activeElement).toBe(codeInput);

    // Non-field form errors remain independent.
    fireEvent.click(screen.getByRole('button', { name: '触发服务错误' }));
    expect(screen.getByText('服务暂不可用')).toBeTruthy();

    // Filling code and submitting clears all errors.
    fireEvent.change(codeInput, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(codeInput.getAttribute('aria-invalid')).toBeNull();
    expect(screen.queryByText('服务暂不可用')).toBeNull();
  });
});
