- Recipe `modules.identity.services`: service name to base URL for the
  default home, layered over the home's `/services` directory and the
  built-in defaults, for a service the home doesn't list or one this host
  reaches at another address. The module already took this setting; the
  recipe couldn't give it. URLs must be https, or http to a loopback or
  tailnet host.
