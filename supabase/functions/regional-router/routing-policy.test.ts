import { describe, expect, it } from 'vitest';
import {
  NoHealthyRegionsError,
  orderHealthyEndpoints,
  type RegionEndpoint,
} from './routing-policy.ts';

const endpoints: RegionEndpoint[] = [
  { region: 'us-east-1', baseUrl: 'https://us.example.com', priority: 1 },
  { region: 'eu-west-1', baseUrl: 'https://eu.example.com', priority: 1 },
];

describe('regional routing policy', () => {
  it('fails with an actionable error when every region is unhealthy', () => {
    expect(() =>
      orderHealthyEndpoints(
        endpoints,
        new Map([
          ['us-east-1', false],
          ['eu-west-1', false],
        ]),
        'us-east-1',
      ),
    ).toThrow(NoHealthyRegionsError);
  });

  it('prefers the detected region among healthy regions', () => {
    expect(
      orderHealthyEndpoints(
        endpoints,
        new Map([
          ['us-east-1', true],
          ['eu-west-1', true],
        ]),
        'eu-west-1',
      )[0].region,
    ).toBe('eu-west-1');
  });

  it('breaks ties by lower priority value before region name', () => {
    const ordered = orderHealthyEndpoints(
      [
        { region: 'ap-southeast-1', baseUrl: 'https://ap.example.com', priority: 2 },
        { region: 'us-east-1', baseUrl: 'https://us.example.com', priority: 1 },
      ],
      new Map([
        ['us-east-1', true],
        ['ap-southeast-1', true],
      ]),
      'eu-west-1',
    );
    expect(ordered.map((ep) => ep.region)).toEqual(['us-east-1', 'ap-southeast-1']);
  });

  it('orders equal-priority ties by region name regardless of input order', () => {
    const healthy = new Map([
      ['us-east-1', true],
      ['eu-west-1', true],
      ['ap-southeast-1', true],
    ]);
    const forward: RegionEndpoint[] = [
      { region: 'us-east-1', baseUrl: 'https://us.example.com', priority: 1 },
      { region: 'eu-west-1', baseUrl: 'https://eu.example.com', priority: 1 },
      { region: 'ap-southeast-1', baseUrl: 'https://ap.example.com', priority: 1 },
    ];
    const reversed = [...forward].reverse();

    const expected = ['ap-southeast-1', 'eu-west-1', 'us-east-1'];
    expect(orderHealthyEndpoints(forward, healthy, 'sa-east-1').map((ep) => ep.region)).toEqual(expected);
    expect(orderHealthyEndpoints(reversed, healthy, 'sa-east-1').map((ep) => ep.region)).toEqual(expected);
  });

  it('keeps unhealthy regions after healthy ones even when they match the detected region', () => {
    const ordered = orderHealthyEndpoints(
      endpoints,
      new Map([
        ['us-east-1', false],
        ['eu-west-1', true],
      ]),
      'us-east-1',
    );
    expect(ordered.map((ep) => ep.region)).toEqual(['eu-west-1', 'us-east-1']);
  });

  it('does not mutate the input endpoint array', () => {
    const input = [...endpoints];
    orderHealthyEndpoints(
      input,
      new Map([
        ['us-east-1', true],
        ['eu-west-1', true],
      ]),
      'eu-west-1',
    );
    expect(input).toEqual(endpoints);
  });
});