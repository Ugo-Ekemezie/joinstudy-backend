import {it, expect, describe} from 'vitest'
import { brandedHtml, textToHtml } from '../../src/utils/mailer';


describe('email layout', () => {
  it('escapes text-only emails and links web addresses', () => {
    const html = textToHtml('Hi <b>Ada</b> & co,\n\nSee https://joinstudy.io/studies/1.\nThanks');
    expect(html).toContain('Hi &lt;b&gt;Ada&lt;/b&gt; &amp; co,');
    expect(html).toContain('<a href="https://joinstudy.io/studies/1" style="color:#5b3fd6">https://joinstudy.io/studies/1</a>.');
    expect(html).toContain('<br>Thanks');
    expect(html.match(/<p /g)).toHaveLength(2);
  });

  it('puts the logo header and footer around every message', () => {
    const html = brandedHtml('<p>Body</p>');
    expect(html).toMatch(/<img src="[^"]*email-header\.png"[^>]*alt="joinStudy"/);
    expect(html).toContain('<p>Body</p>');
    expect(html).toContain('hello@joinstudy.io');
  });
});
